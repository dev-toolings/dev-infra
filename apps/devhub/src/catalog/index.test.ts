import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, lstatSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "./index";
import type { Component, ProjectInput } from "@devhub/contracts";
import { publicProject } from "../public";

let base = "";
let catalog: Catalog;
let projectRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "devhub-catalog-"));
  mkdirSync(join(base,"infra")); mkdirSync(join(base,"roots"));
  projectRoot = join(base,"roots","app"); mkdirSync(projectRoot,{recursive:true}); mkdirSync(join(base,"roots","live"));
  catalog = new Catalog({stateDir:join(base,"state"),infraDir:join(base,"infra")});
  catalog.addRoot(join(base,"roots"),"Fixtures");
});
afterEach(() => { catalog?.close(); if (base) rmSync(base,{recursive:true,force:true}); });

function project(id = "app"): ProjectInput {
  return { id,name:"Fixture app",root:projectRoot,components:[{id:"web",name:"Web",kind:"native",cwd:projectRoot,argv:["bun","run","serve"],dependsOn:[]}] };
}

describe("Catalog", () => {
  test("rejects root traversal and symlink escapes", () => {
    expect(() => catalog.assertAllowedPath(join(base,"outside"),false)).toThrow();
    const outside = join(base,"outside"); mkdirSync(outside);
    const link = join(projectRoot,"escape"); symlinkSync(outside,link);
    expect(() => catalog.assertAllowedPath(join(link,"missing"),false)).toThrow();
  });

  test("lists real subfolders only, sorted, and hides dot folders, symlinks and files", async () => {
    const dir = join(base,"browse"); mkdirSync(join(dir,"zeta"),{recursive:true}); mkdirSync(join(dir,"alpha")); mkdirSync(join(dir,".hidden"));
    writeFileSync(join(dir,"file.txt"),""); symlinkSync(join(dir,"alpha"),join(dir,"link"));
    const listing = await catalog.listDirectories(dir);
    expect(listing.entries).toEqual([{name:"alpha",path:join(dir,"alpha")},{name:"zeta",path:join(dir,"zeta")}]);
    expect(listing.parent).toBe(base);
    expect((await catalog.listDirectories(join(dir,"link"))).path).toBe(join(dir,"alpha"));
  });

  test("starts in the home folder and reports no parent at the disk root", async () => {
    const home = process.env.HOME; process.env.HOME = projectRoot;
    try { expect((await catalog.listDirectories()).path).toBe(projectRoot); } finally { process.env.HOME = home; }
    const root = await catalog.listDirectories("/");
    expect(root.parent).toBeNull();
    expect(root.places).toContain("/");
  });

  test("keeps protected DevHub folders out of the listing and refuses to open them", async () => {
    expect((await catalog.listDirectories(base)).entries.map((entry) => entry.name)).toEqual(["roots"]);
    await expect(catalog.listDirectories(join(base,"infra"))).rejects.toMatchObject({code:"unsafe_path",status:403});
  });

  test("maps folder read failures to a clear error", async () => {
    writeFileSync(join(base,"file.txt"),"");
    await expect(catalog.listDirectories("relative/path")).rejects.toMatchObject({status:400});
    await expect(catalog.listDirectories(join(base,"missing"))).rejects.toMatchObject({code:"path_not_found",status:404});
    await expect(catalog.listDirectories(join(base,"file.txt"))).rejects.toMatchObject({status:400});
    const locked = join(base,"locked"); mkdirSync(locked,{mode:0o000});
    await expect(catalog.listDirectories(locked)).rejects.toMatchObject({code:"path_forbidden",status:403});
    chmodSync(locked,0o700);
  });

  test("Compose components may declare validation argv, never run argv, and keep it out of public DTOs", () => {
    writeFileSync(join(projectRoot,"compose.yml"),"services:\n  web:\n    image: nginx\n");
    const input = (extra: Partial<Component>): ProjectInput => ({ ...project(), components:[{ id:"web",name:"Web",kind:"compose",cwd:projectRoot,compose:{files:["compose.yml"],projectName:"fixture-app",profiles:[],services:["web"]},dependsOn:[],...extra }] });
    expect(() => catalog.createProject(input({argv:["true"]}))).toThrow("Compose components cannot define arbitrary argv");
    for (const argv of [[],["-x"],[""],["a\nb"]]) expect(() => catalog.createProject(input({validation:{argv}}))).toThrow("Invalid validation argv");
    const created = catalog.createProject(input({validation:{argv:["SENTINEL_VALIDATE"]}}));
    expect(catalog.getProject(created.id).components[0]?.validation).toEqual({argv:["SENTINEL_VALIDATE"]});
    expect(JSON.stringify(publicProject(created))).not.toContain("SENTINEL_VALIDATE");
  });

  test("refuses a new project or component ID with uppercase letters, which the runtime cannot run", () => {
    expect(() => catalog.createProject({ ...project(), id:"Shop" })).toThrow("use lowercase letters");
    const [web] = project().components;
    expect(() => catalog.createProject({ ...project(), components:[{ ...web!, id:"Web" }] })).toThrow("use lowercase letters");
  });

  test("persists project and record metadata across reopen", () => {
    catalog.createProject(project());
    catalog.putRecord("logs","cursor",{seq:4});
    catalog.close();
    catalog = new Catalog({stateDir:join(base,"state"),infraDir:join(base,"infra")});
    expect(catalog.getProject("app").components[0]?.id).toBe("web");
    expect(catalog.getRecord("logs","cursor")).toEqual({seq:4});
  });

  test("rejects missing dependencies and cycles", () => {
    const missing = project(); missing.components[0]!.dependsOn=["ghost"];
    expect(() => catalog.createProject(missing)).toThrow();
    const cycle = project(); cycle.components=[
      {id:"one",name:"One",kind:"native",cwd:projectRoot,argv:["run"],dependsOn:["two"]},
      {id:"two",name:"Two",kind:"native",cwd:projectRoot,argv:["run"],dependsOn:["one"]},
    ];
    expect(() => catalog.createProject(cycle)).toThrow();
  });

  test("claims one active operation and reuses a matching idempotency key", () => {
    catalog.createProject(project());
    const claimed = catalog.claimOperation("app","start",["web"],"run-1");
    const duplicate = catalog.claimOperation("app","start",["web"],"run-1");
    expect(claimed.acquired).toBe(true);
    expect(duplicate.acquired).toBe(false);
    expect(duplicate.operation.id).toBe(claimed.operation.id);
    expect(() => catalog.claimOperation("app","stop",["web"],"run-1")).toThrow();
    expect(() => catalog.claimOperation("app","stop",["web"])).toThrow();
    catalog.updateOperation(claimed.operation.id,{state:"running"});
    catalog.updateOperation(claimed.operation.id,{state:"succeeded"});
    expect(catalog.claimOperation("app","start",["web"],"run-1").acquired).toBe(false);
  });

  test("rejects shared infrastructure Compose identity", () => {
    writeFileSync(join(projectRoot,"compose.yml"),"services: {}\n");
    for (const projectName of ["infra-postgres","INFRA-Postgres"]) {
      const input = project(); input.components=[{id:"db",name:"Database",kind:"compose",cwd:projectRoot,dependsOn:[],compose:{files:["compose.yml"],projectName,profiles:[],services:["postgres"]}}];
      expect(() => catalog.createProject(input)).toThrow();
    }
  });

  test("rejects URL port collisions across projects", () => {
    const first = project(); first.components[0]!.url="http://127.0.0.1:8123/";
    catalog.createProject(first);
    const secondRoot = join(base,"roots","second"); mkdirSync(secondRoot);
    const second = project("second"); second.root=secondRoot; second.components[0]!.cwd=secondRoot; second.components[0]!.url="http://localhost:8123/";
    expect(() => catalog.createProject(second)).toThrow();
  });

  test("allows callback reads and rolls back callback failures", () => {
    catalog.createProject(project());
    expect(catalog.updateRecord("log-state","app",() => ({project:catalog.getProject("app").id}))).toEqual({project:"app"});
    expect(() => catalog.updateRecord("log-state","broken",() => { throw new Error("fixture"); })).toThrow("fixture");
    expect(catalog.getRecord("log-state","broken")).toBeUndefined();
    expect(() => catalog.updateRecord("log-state","nested",() => { catalog.putRecord("log-state","inner",1); return 2; })).toThrow();
    expect(catalog.getRecord("log-state","inner")).toBeUndefined();
  });

  test("keeps operation errors redacted and rejects terminal reversal", () => {
    catalog.createProject(project());
    const op = catalog.claimOperation("app","start",["web"]).operation;
    catalog.updateOperation(op.id,{state:"running"});
    const failed = catalog.updateOperation(op.id,{state:"failed",error:"password=hunter2 https://user:secret@example.test token=abc"});
    expect(failed.error).not.toContain("hunter2");
    expect(failed.error).not.toContain("secret@");
    expect(failed.error).not.toContain("token=abc");
    expect(() => catalog.updateOperation(op.id,{state:"running"})).toThrow();
  });

  test("restricts state and SQLite modes", () => {
    const state = join(base,"state");
    expect(lstatSync(state).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(state,"catalog.sqlite")).mode & 0o777).toBe(0o600);
  });
  test("recovers only operations whose owner process is gone", () => {
    catalog.createProject(project("dead")); catalog.createProject({ ...project("live"), root: join(base, "roots", "live"), components: [{ ...project().components[0]!, cwd: join(base, "roots", "live") }] });
    const dead = catalog.claimOperation("dead", "start", ["web"]).operation;
    const live = catalog.claimOperation("live", "start", ["web"]).operation;
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const raw = new Database(join(base, "state", "catalog.sqlite"));
    raw.query("UPDATE operations SET owner_pid=?, owner_start='1' WHERE id=?").run(2 ** 22 + 7, dead.id);
    raw.close();
    catalog.recoverOperations();
    expect(catalog.getOperation(dead.id).state).toBe("unknown");
    expect(catalog.getOperation(live.id).state).toBe("queued");
  });
});
