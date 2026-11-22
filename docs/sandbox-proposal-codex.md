# Une sandbox locale dans DevHub

## 1. Ce que je mettrais derrière le bouton

Dans DevHub, je clique sur **Nouvelle sandbox**, je choisis **Hono + PostgreSQL**
et j'ouvre une petite application avec des données fictives. Je peux modifier
son code dans mon éditeur, remettre ses données à zéro et récupérer mes commits.

Trois usages sont plausibles.

- **Essayer une stack ou une configuration** dans un environnement local jetable.
  C'est le premier usage que je livrerais. Il sert même sans projet existant.
- **Développer une branche avec ses dépendances**. DevHub a déjà les
  environnements de feature. Une sandbox issue d'une recette de projet approuvée
  pourrait venir ensuite, avec ses propres services et données fictives.
- **Exécuter du code inconnu ou des agents non fiables**. Cet usage exige un
  autre niveau de confinement, avec un moteur dans une VM et un accès hôte minimal.

## 2. Les briques déjà présentes

- **Projets**. Le formulaire calcule un aperçu côté serveur pour la sélection
  courante (`apps/web/src/components/views/create-project.tsx:286`). L'API
  applique le plan et renvoie le projet et son opération
  (`apps/devhub/src/api/index.ts:423`). `devhub new` sépare aperçu et application
  (`apps/devhub/src/cli/index.ts:179`). Le générateur fournit les fichiers et
  les versions, mais son exécution provisionne les services partagés
  (`apps/devhub/src/create/index.ts:264` et `:325`). Je réutiliserais le catalogue,
  le modèle d'application et le principe de l'aperçu.
- **Features**. Une recette JSON explicite prime sur celle que DevHub dérive
  d'un projet (`apps/devhub/src/environments/index.ts:110`). Les recettes v1
  déclarent dépôts, étapes de bootstrap, routes et ressources
  (`packages/contracts/src/environments.ts:1`). La création fixe un SHA par
  dépôt, réserve un ID avec verrou et clé d'idempotence, puis lance le runtime
  (`apps/devhub/src/environments/index.ts:265` et `:287`). Le registre persiste
  dans le catalogue SQLite (`apps/devhub/src/environments/index.ts:135`,
  `apps/devhub/src/catalog/index.ts:478`).
- **Isolation**. `shared` permet des réseaux et volumes externes approuvés.
  `dedicated` les refuse. `hardened` ajoute les réseaux internes, réduit les
  capacités et limite la sortie Internet aux services explicitement déclarés
  (`apps/devhub/src/environments/recipe.ts:141`,
  `apps/devhub/src/environments/compose.ts:106` et `:310`).
  Une feature dérivée d'un projet est `shared`, reprend son env, rejoint son
  réseau et peut copier sa base Postgres
  (`apps/devhub/src/environments/project.ts:49`, `:114` et `:155`).
- **Exploitation**. La passerelle Caddy publie un port aléatoire sur le
  loopback (`apps/devhub/src/environments/compose.ts:381`). Le moteur suit
  migrations, seed et santé, puis réconcilie les arrêts sur inactivité
  (`apps/devhub/src/environments/index.ts:440` et `:734`).
  Le panneau liste les recettes, suit les étapes et ouvre l'aperçu
  (`apps/web/src/components/views/environments-view.tsx:41` et `:195`).
  Bash transmet `devhub env` à Bun (`bin/devhub:297`). Le MCP stdio expose
  déjà création, état, exécution et suppression des features
  (`apps/devhub/src/mcp/index.ts:30` et `:48`).
- **Versions**. On dispose de correctifs épinglés et d'un rapport qui distingue
  le correctif disponible d'une nouvelle branche de versions (Git `18dc27c`,
  `12d6dfd`, `6093158`). La sélection affiche les versions exactes et le dernier
  bilan de support (`apps/web/src/components/views/create-project.tsx:130`,
  `apps/devhub/src/versions/index.ts:14`).

## 3. Un seul moteur, un cycle de vie dédié

1. **Créer.** Choisir un modèle livré par DevHub et un nom. Afficher services,
   versions, limites et politique réseau avant lancement. Le modèle associe une
   source Git locale versionnée, une recette interne et un jeu fictif. DevHub
   prépare cette source dans son état privé et valide son chemin canonique et
   son SHA contre le manifeste du modèle. Le moteur crée le worktree, lance
   Compose, migre et peuple Postgres, puis ouvre l'aperçu après les checks.
2. **Utiliser.** Ouvrir l'aperçu ou le dossier, lire les logs filtrés et suivre
   les étapes. L'arrêt et la reprise conservent le code et les données. Arrêt
   après une heure sans action DevHub avec le timer existant. Afficher si ce
   timer est actif et préciser que consulter l'aperçu ne prolonge pas le délai.
3. **Réinitialiser les données.** Confirmer le périmètre affiché. Sous le verrou
   actuel, retirer l'aperçu, arrêter et retirer les conteneurs, puis effacer
   uniquement les volumes nommés de données possédés par cette sandbox et
   désignés par le modèle. Garder le même ID, les images, le worktree et la
   branche. Effacer les marqueurs des migrations et du seed concernés, relancer
   sur le code courant et rouvrir l'aperçu après les checks. Enregistrer la phase
   avant toute suppression et marquer la purge terminée avant de recréer les
   volumes. Après interruption, reprendre cette opération avec la même clé
   au lieu de lancer une nouvelle purge. Bloquer le démarrage ordinaire tant
   que le reset est en cours ou à reprendre.
4. **Détruire.** Après confirmation, vérifier d'abord le worktree. Un fichier
   modifié, ignoré ou non suivi bloque la suppression. Puis retirer l'aperçu,
   les conteneurs, réseaux, volumes et fichiers privés inventoriés, ainsi que
   le worktree propre. Garder la branche et les commits. Réinspecter les
   ressources avant chaque suppression (labels DevHub et Compose, ID réseau).
   Persister la progression et le dernier inventaire pour reprendre une
   suppression partielle (`apps/devhub/src/environments/docker.ts:58` et `:140`,
   `apps/devhub/src/environments/index.ts:614`).

### Surfaces et contrat

- **Web.** Filtre **Sandboxes** dans **Environnements**, avec un bouton de
  création. Réutiliser le suivi de l'état et les cartes actuelles. Conserver
  la clé d'idempotence sur une relance du même formulaire et afficher les
  données visées dans les dialogues **Réinitialiser les données** et
  **Détruire**. Ouvrir l'aperçu sur un nom loopback propre à la sandbox,
  `sandbox-<id>.localhost`, dans un nouvel onglet.
- **CLI.** `devhub env sandbox templates|create|list|status|start|stop|logs|
  reset|destroy` (une sous-commande à la fois). Garder `--json` et
  `--idempotency-key` pour création et reset. Exiger une confirmation
  explicite pour reset ou destruction en usage non interactif.
- **API.** `/api/v1/sandboxes` avec `GET /templates`, `GET /`, `POST /`,
  `GET /:id`, `GET /:id/logs`, `POST /:id/{start,stop,reset}` et `DELETE /:id`
  sous ce préfixe. Reprendre session, Origin, contrôle d'ID et enveloppe v1
  (`apps/devhub/src/api/index.ts:238` et `:313`). Le registre rend l'étape
  lisible pendant la création. Restreindre les routes et les commandes
  historiques de feature à leurs propres IDs.
- **MCP.** Commencer avec `sandbox_templates`, `sandbox_create` et
  `sandbox_status`. Retourner ID, état, worktree et aperçu. Garder reset et
  destruction dans le panneau et le CLI, avec confirmation. Restreindre
  aussi les outils `feature_*` aux IDs de features.
- **Contrats.** Dans `packages/contracts/src/environments.ts`, typer
  `SandboxTemplate`, `CreateSandbox` (modèle, nom, clé) et la variante
  `SandboxEnvironment`. Partager ID, runtime, worktrees, état, opération et
  aperçu avec `Environment`. Exposer `kind: "sandbox"`, modèle et révision,
  isolation effective et versions. Lire les entrées historiques sans `kind`
  comme features. Ajouter l'action `reset` et les méthodes sandbox au port
  existant. Le registre privé conserve les digests, volumes réinitialisables,
  clé et phase de reprise. Aucun chemin ou secret arbitraire dans les entrées.

## 4. Flux

```text
.---------------------------------------.
|          Panneau / CLI / MCP          |
'-------------------+-------------------'
                    |
                    v
.-------------------+-------------------.       .-----------------------.
|     DevHub, modele et cycle de vie    +  - - >+                       )
'-------------------+-------------------'       (    Registre SQLite    )
                    |                           '-----------------------'
                    v
.-------------------+-------------------.
|     Compose durci, reseau interne     |
|     App, Postgres et volume prive     |
|       Caddy, apercu sur loopback      |
'---------------------------------------'
```

## 5. Périmètre de confiance et risques

- **Réseau.** `hardened` et sortie Internet fermée pour les services.
  Aucun réseau ou volume externe, notamment `dev-shared-net`
  (`compose.yml:226`). Seul Caddy publie sur `127.0.0.1`. L'app et Postgres
  restent sur le réseau interne. Les dépendances sont déjà dans des images de
  confiance épinglées par digest. Le contrôleur les récupère, et une mise à
  jour passe par une nouvelle révision du modèle.
- **Hôte.** Docker partage le noyau. Exécuter l'app sans privilèges et monter
  seulement les fichiers de travail requis, en lecture seule côté conteneur.
  Déclarer les capacités minimales nécessaires à Postgres. Refuser mode hôte,
  périphériques, montages hors périmètre et accès à l'API Docker. La confiance
  dans les modèles et leurs images borne cette première version.
- **Dozzle.** Le profil `core` monte le socket Docker brut dans Dozzle
  (`compose.yml:155`). Il a la visibilité du moteur, au-delà des frontières
  réseau. Réserver Dozzle à l'opérateur de l'hôte. Lire les logs sandbox via
  DevHub, filtrés par propriétaire et expurgés. Vérifier les sessions et les
  origines de l'API depuis l'aperçu, y compris la portée des cookies entre
  hôtes. Un montage en lecture seule du socket ne filtre pas les requêtes
  à l'API Docker. Réserver ses accès aux services de confiance.
- **Ressources.** Reprendre limites CPU et mémoire par service, quotas de
  concurrence, seuil de disque libre et rotation des logs
  (`apps/devhub/src/environments/compose.ts:371`,
  `apps/devhub/src/environments/index.ts:218`). Ajouter une limite de PID
  par service et montrer les refus de capacité, y compris le pool de réseaux.
  Le seuil d'espace libre ne constitue pas un quota de stockage.
- **Données et limites du premier lot.** Utiliser des identifiants de test
  générés par sandbox et des fichiers privés `0600`. Exclure de l'offre
  initiale la copie de `.env` ou de bases projet, le Compose et le Dockerfile
  fournis par le client, le shell libre depuis le panneau ou le MCP,
  l'exposition publique et le multi-utilisateur. Le code non fiable attend
  un fournisseur VM avec un modèle de menace propre.

## 6. Livraison par étapes

1. **Lancer le modèle local depuis le CLI.** Vérifier deux sandboxes sur le
   même hôte, ports distincts, écritures Postgres isolées, échec des accès
   inter-sandbox et à l'hôte, absence de socket, limites et digests inspectés.
2. **Réinitialiser ou détruire une seule instance.** Couper le processus
   après la purge puis après la recréation. Relancer avec la même clé et
   vérifier le seed, le code conservé, le refus sur worktree sale et
   l'autre sandbox intacte. Vérifier aussi arrêt et reprise sans perte.
3. **Piloter depuis l'app.** Vérifier le parcours jusqu'à l'aperçu, un double
   envoi qui garde le même ID, les deux confirmations, l'arrêt par timer et
   les mutations refusées sans session ou depuis l'origine d'aperçu.
4. **Autoriser la création MCP.** Vérifier création et statut sur la recette
   du catalogue, refus d'un ID hors périmètre et absence d'outil de purge.

## 7. Questions à trancher

1. Premier usage ? **Un modèle fictif autonome** / une recette de projet approuvée.
2. Durée avant arrêt avec conservation des données ? **Une heure** / quatre heures.
3. Après destruction ? **Branche et commits conservés, données jetables** /
   archivage des données explicite avant destruction.
4. Qui fournit le code ? **Le propriétaire de l'hôte et les modèles DevHub** /
   des tiers ou des agents non fiables, avec un fournisseur VM dès le départ.
