package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// bound is one comparison of a Composer range, such as `>=7.4.0`.
type bound struct {
	operator string
	version  []int
}

var (
	boundSyntax = regexp.MustCompile(`(?i)^(>=|<=|>|<|==|=)?\s*v?(\d+(?:\.\d+)*)(?:-?(?:alpha|beta|rc|dev)[.\d]*)?$`)
	hyphenRange = regexp.MustCompile(`^(\S+)\s+-\s+(\S+)$`)
	operatorGap = regexp.MustCompile(`([<>=])\s+`)
)

func (b bound) holds(version []int) bool {
	order := compareVersions(version, b.version)
	switch b.operator {
	case ">=":
		return order >= 0
	case "<=":
		return order <= 0
	case ">":
		return order > 0
	case "<":
		return order < 0
	}
	return order == 0
}

// parseRange reads the alternatives of a Composer range. It refuses what it does not know: a range read
// wrong would call a vulnerable pin healthy.
func parseRange(text string) ([][]bound, error) {
	alternatives := [][]bound{}
	for _, alternative := range strings.Split(strings.ReplaceAll(text, "||", "|"), "|") {
		alternative = hyphenRange.ReplaceAllString(strings.TrimSpace(alternative), ">=$1,<=$2")
		alternative = operatorGap.ReplaceAllString(alternative, "$1")
		bounds := []bound{}
		for _, token := range strings.FieldsFunc(alternative, func(r rune) bool { return r == ',' || r == ' ' }) {
			match := boundSyntax.FindStringSubmatch(token)
			if match == nil {
				return nil, fmt.Errorf("unreadable version range %q", text)
			}
			bounds = append(bounds, bound{match[1], parts(match[2])})
		}
		if len(bounds) == 0 {
			return nil, fmt.Errorf("unreadable version range %q", text)
		}
		alternatives = append(alternatives, bounds)
	}
	return alternatives, nil
}

func matching(alternatives [][]bound, version []int) []bound {
	for _, bounds := range alternatives {
		if !slices.ContainsFunc(bounds, func(b bound) bool { return !b.holds(version) }) {
			return bounds
		}
	}
	return nil
}

// firstFixed follows the ranges up from an affected version: the end of one is often the start of the next.
func firstFixed(alternatives [][]bound, version []int) string {
	for range len(alternatives) + 1 {
		bounds := matching(alternatives, version)
		if bounds == nil {
			return strings.Trim(strings.ReplaceAll(fmt.Sprint(version), " ", "."), "[]")
		}
		end := slices.IndexFunc(bounds, func(b bound) bool { return b.operator == "<" })
		if end < 0 {
			return ""
		}
		version = bounds[end].version
	}
	return ""
}

type remoteSource struct {
	ID string `json:"remoteId"`
}

type composerAdvisory struct {
	ID       string         `json:"advisoryId"`
	CVE      string         `json:"cve"`
	Title    string         `json:"title"`
	Affected string         `json:"affectedVersions"`
	Severity string         `json:"severity"`
	Sources  []remoteSource `json:"sources"`
}

func (a composerAdvisory) in(known []Vuln) bool {
	return slices.ContainsFunc(known, func(vuln Vuln) bool {
		return a.CVE != "" && a.CVE == vuln.CVE || slices.Contains(a.Sources, remoteSource{vuln.ID})
	})
}

// composerAdvisories lists the advisories that make Composer refuse to install a version, except those
// already known. OSV misses some of them, and a refused pin stops every new project that uses it.
func (s Sources) composerAdvisories(ctx context.Context, name, version string, known []Vuln) ([]Vuln, error) {
	var out struct {
		Advisories map[string][]composerAdvisory `json:"advisories"`
	}
	query := url.Values{"packages[]": {name}}.Encode()
	if err := s.request(ctx, http.MethodGet, s.Advisories+"/api/security-advisories/?"+query, nil, &out); err != nil {
		return nil, err
	}
	vulns := []Vuln{}
	var failures error
	for _, advisory := range out.Advisories[name] {
		alternatives, err := parseRange(advisory.Affected)
		if err != nil {
			failures = errors.Join(failures, fmt.Errorf("%s: %w", advisory.ID, err))
			continue
		}
		if matching(alternatives, parts(version)) == nil || advisory.in(known) {
			continue
		}
		// OSV says moderate where Packagist says medium.
		severity := strings.Replace(strings.ToLower(advisory.Severity), "medium", "moderate", 1)
		vulns = append(vulns, Vuln{ID: advisory.ID, CVE: advisory.CVE, Summary: advisory.Title, Severity: severity, Fixed: firstFixed(alternatives, parts(version))})
	}
	return vulns, failures
}
