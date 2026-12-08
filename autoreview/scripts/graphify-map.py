#!/usr/bin/env python3
"""Map this repo with graphify (AST only, no LLM).

Run:  graphify-map  (or: C:\\graphify\\python\\python.exe scripts\\graphify-map.py)
Output: graphify-out/{graph.json, graph.html, GRAPH_REPORT.md, obsidian/}
"""
from __future__ import annotations
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "graphify-out"
CODE_DIRS = ["runner", "lib", "scripts", "test"]
EXTS = {".js", ".ts", ".py"}


def main() -> int:
    from graphify.extract import collect_files, extract
    from graphify.build import build_from_json
    from graphify.cluster import score_all
    from graphify.analyze import god_nodes, surprising_connections, suggest_questions
    from graphify.report import generate
    from graphify.export import to_json, to_html, to_obsidian
    import networkx as nx
    from networkx.algorithms.community import greedy_modularity_communities

    files: list[Path] = []
    for d in CODE_DIRS:
        p = ROOT / d
        if p.exists():
            files.extend(f for f in collect_files(p) if f.suffix in EXTS)
    files = sorted(set(files))
    if not files:
        print("no code files", file=sys.stderr)
        return 1

    extraction = extract(files)
    G = build_from_json(extraction)
    if G.number_of_nodes() == 0:
        print("graph is empty", file=sys.stderr)
        return 1

    if G.number_of_edges():
        raw = greedy_modularity_communities(G)
        raw = sorted(raw, key=len, reverse=True)
        communities = {i: sorted(c) for i, c in enumerate(raw)}
    else:
        communities = {i: [n] for i, n in enumerate(sorted(G.nodes))}

    cohesion = score_all(G, communities)
    labels = {}
    for cid, nodes in communities.items():
        names = [G.nodes[n].get("label", n) for n in nodes[:3]]
        labels[cid] = "Community %d: %s" % (cid, ", ".join(names))

    detection = {
        "total_files": len(files),
        "total_words": sum(len(f.read_text(errors="ignore").split()) for f in files),
        "files": {"code": [str(f.relative_to(ROOT)) for f in files]},
        "skipped_sensitive": [],
        "needs_graph": True,
        "warning": None,
    }
    tokens = {"input": 0, "output": 0}
    gods = god_nodes(G)
    surprises = surprising_connections(G, communities)
    questions = suggest_questions(G, communities, labels)

    OUT.mkdir(exist_ok=True)
    report = generate(G, communities, cohesion, labels, gods, surprises, detection, tokens,
                      str(ROOT), suggested_questions=questions)
    (OUT / "GRAPH_REPORT.md").write_text(report, encoding="utf-8")
    to_json(G, communities, str(OUT / "graph.json"))
    to_html(G, communities, str(OUT / "graph.html"), community_labels=labels)
    n = to_obsidian(G, communities, str(OUT / "obsidian"), community_labels=labels, cohesion=cohesion)
    print(f"Obsidian: {n} notes")

    god_lines = [f"- **{g.get('label', g.get('id'))}** (degree {g.get('degree', '?')})" for g in gods[:10]] if gods else ["- (none)"]
    comm_lines = []
    for cid, nodes in communities.items():
        comm_lines.append(f"### {labels[cid]}  ({len(nodes)} nodes, cohesion {cohesion.get(cid)})")
        comm_lines.append("")
        comm_lines.append(", ".join(f"`{G.nodes[n].get('label', n)}`" for n in nodes[:25]))
        comm_lines.append("")
    summary = "\n".join([
        "# Code map", "",
        f"- Files: {len(files)}",
        f"- Nodes: {G.number_of_nodes()}",
        f"- Edges: {G.number_of_edges()}",
        f"- Communities: {len(communities)}",
        f"- Output: `graphify-out/graph.html`, `graphify-out/obsidian/`, `graphify-out/GRAPH_REPORT.md`",
        "", "## God nodes", "", *god_lines, "", "## Communities", "", *comm_lines,
    ])
    (OUT / "CODEMAP.md").write_text(summary, encoding="utf-8")
    print(f"Graph: {G.number_of_nodes()} nodes, {G.number_of_edges()} edges, {len(communities)} communities")
    print(f"Output: {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
