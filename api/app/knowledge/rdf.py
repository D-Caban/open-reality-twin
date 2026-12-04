"""RDF for the scene: terms, a Turtle reader / writer, and OWL 2 RL reasoning.

With rdflib installed (pip install rdflib owlrl) `to_rdflib()` hands the triples to rdflib, `sparql()` runs
full SPARQL 1.1 on them, and owlrl's OWL 2 RL closure can replace the built-in one. Without it, this module
still reads the ontology (a Turtle subset: prefixes, `a`, `;` `,` lists, blank-node property lists,
collections, typed / language literals) and materializes the inferences the page and the database use:

  rdfs:subClassOf / subPropertyOf (transitive, and applied to instances), owl:equivalentClass,
  owl:inverseOf, owl:SymmetricProperty, owl:TransitiveProperty, rdfs:domain / rdfs:range,
  owl:intersectionOf and owl:someValuesFrom restrictions (OWL 2 RL rules cls-int1/2, cls-svf1).

Terms: IRIs are strings in prefixed form ("ort:Load", "site:R2") or "<full>"; blank nodes "_:b3";
literals are `Lit(value, datatype)`.
"""
from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable, Iterator

ORT = "https://d-caban.github.io/open-reality-twin/ontology#"
PREFIXES = {
    "ort": ORT,
    "site": "https://d-caban.github.io/open-reality-twin/site#",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "rdfs": "http://www.w3.org/2000/01/rdf-schema#",
    "owl": "http://www.w3.org/2002/07/owl#",
    "xsd": "http://www.w3.org/2001/XMLSchema#",
    "skos": "http://www.w3.org/2004/02/skos/core#",
    "bot": "https://w3id.org/bot#",
}
TYPE, SUBCLASS, SUBPROP = "rdf:type", "rdfs:subClassOf", "rdfs:subPropertyOf"


@dataclass(frozen=True)
class Lit:
    value: object
    datatype: str | None = None  # "xsd:decimal" ...; None = plain string
    lang: str | None = None


Term = "str | Lit"
Triple = tuple


# ---------------------------------------------------------------------------------------------- Turtle in
_TOKEN = re.compile(r'''
    (?P<ws>\s+|\#[^\n]*) |
    (?P<iri><[^>\s]*>) |
    (?P<str>"""(?:[^"\\]|\\.|"(?!""))*"""|"(?:[^"\\\n]|\\.)*") |
    (?P<num>[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?) |
    (?P<kw>@prefix|@base|PREFIX|BASE|true|false|a(?=[\s;,.\]\)]) ) |
    (?P<lang>@[a-zA-Z]+(?:-[a-zA-Z0-9]+)*) |
    (?P<dt>\^\^) |
    (?P<bnode>_:[A-Za-z0-9_.-]*[A-Za-z0-9_-]) |
    (?P<pname>[A-Za-z][\w.-]*?:(?:[\w%-](?:[\w.%-]*[\w%-])?)?|:(?:[\w%-](?:[\w.%-]*[\w%-])?)?) |
    (?P<punct>[;,.\[\]\(\)])
''', re.X)

_ESC = {"t": "\t", "n": "\n", "r": "\r", '"': '"', "'": "'", "\\": "\\", "b": "\b", "f": "\f"}


def _unescape(s: str) -> str:
    return re.sub(r'\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)', lambda m: chr(int(m.group(1)[1:], 16)) if m.group(1)[0] in "uU" else _ESC.get(m.group(1), m.group(1)), s)


def parse_turtle(text: str) -> tuple[list[Triple], dict[str, str]]:
    """Triples and prefixes of a Turtle document (the subset described above)."""
    toks: list[tuple[str, str]] = []
    pos = 0
    while pos < len(text):
        m = _TOKEN.match(text, pos)
        if not m:
            raise ValueError(f"Turtle: cannot read at {text[pos:pos + 40]!r}")
        pos = m.end()
        if m.lastgroup != "ws":
            toks.append((m.lastgroup, m.group()))
    prefixes: dict[str, str] = {}
    triples: list[Triple] = []
    i = 0
    nb = [0]

    def bnode() -> str:
        nb[0] += 1
        return f"_:b{nb[0]}"

    def iri_of(tok: tuple[str, str]) -> str:
        kind, v = tok
        if kind == "iri":
            full = v[1:-1]
            for p, ns in PREFIXES.items():
                if full.startswith(ns) and re.fullmatch(r"[\w.-]*", full[len(ns):]):
                    return f"{p}:{full[len(ns):]}"
            return v
        if kind == "pname":
            p, local = v.split(":", 1)
            if p not in prefixes and p not in PREFIXES:
                raise ValueError(f"Turtle: unknown prefix {p}:")
            ns = prefixes.get(p, PREFIXES.get(p))
            for q, n2 in PREFIXES.items():  # normalise to the standard prefixes
                if n2 == ns:
                    return f"{q}:{local}"
            return f"<{ns}{local}>"
        if kind == "bnode":
            return v
        raise ValueError(f"Turtle: expected an IRI, got {v!r}")

    def term() -> object:
        nonlocal i
        kind, v = toks[i]
        if kind == "punct" and v == "[":
            i += 1
            b = bnode()
            if toks[i] != ("punct", "]"):
                pred_obj_list(b)
            assert toks[i] == ("punct", "]"), "Turtle: ] expected"
            i += 1
            return b
        if kind == "punct" and v == "(":
            i += 1
            items = []
            while toks[i] != ("punct", ")"):
                items.append(term())
            i += 1
            if not items:
                return "rdf:nil"
            head = cur = bnode()
            for n, it in enumerate(items):
                triples.append((cur, "rdf:first", it))
                nxt = "rdf:nil" if n == len(items) - 1 else bnode()
                triples.append((cur, "rdf:rest", nxt))
                cur = nxt
            return head
        if kind == "str":
            raw = v[3:-3] if v.startswith('"""') else v[1:-1]
            s = _unescape(raw)
            i += 1
            if i < len(toks) and toks[i][0] == "lang":
                i += 1
                return Lit(s, None, toks[i - 1][1][1:])
            if i < len(toks) and toks[i][0] == "dt":
                i += 1
                dt = iri_of(toks[i])
                i += 1
                return Lit(_cast(s, dt), dt)
            return Lit(s)
        if kind == "num":
            i += 1
            if re.fullmatch(r"[+-]?\d+", v):
                return Lit(int(v), "xsd:integer")
            return Lit(float(v), "xsd:decimal" if "e" not in v.lower() else "xsd:double")
        if kind == "kw" and v in ("true", "false"):
            i += 1
            return Lit(v == "true", "xsd:boolean")
        i += 1
        return iri_of((kind, v))

    def pred_obj_list(s: str) -> None:
        nonlocal i
        while True:
            kind, v = toks[i]
            if kind == "kw" and v == "a":
                p = "rdf:type"
                i += 1
            else:
                p = iri_of(toks[i])
                i += 1
            while True:
                triples.append((s, p, term()))
                if toks[i] == ("punct", ","):
                    i += 1
                    continue
                break
            if toks[i] == ("punct", ";"):
                i += 1
                while toks[i] == ("punct", ";"):
                    i += 1
                if toks[i] in (("punct", "."), ("punct", "]")):
                    return
                continue
            return

    while i < len(toks):
        kind, v = toks[i]
        if kind == "kw" and v in ("@prefix", "PREFIX"):
            name = toks[i + 1][1].rstrip(":")
            prefixes[name] = toks[i + 2][1][1:-1]
            i += 3
            if i < len(toks) and toks[i] == ("punct", "."):
                i += 1
            continue
        s = term()
        if not (toks[i] == ("punct", ".")):
            pred_obj_list(s)
        assert toks[i] == ("punct", "."), f"Turtle: . expected near {toks[i]}"
        i += 1
    return triples, prefixes


def _cast(s: str, dt: str) -> object:
    try:
        if dt in ("xsd:integer", "xsd:int", "xsd:long"):
            return int(s)
        if dt in ("xsd:decimal", "xsd:double", "xsd:float"):
            return float(s)
        if dt == "xsd:boolean":
            return s == "true"
    except ValueError:
        pass
    return s


# ---------------------------------------------------------------------------------------------- Turtle out
def _fmt(t: object) -> str:
    if isinstance(t, Lit):
        v = t.value
        if isinstance(v, bool):
            return "true" if v else "false"
        if isinstance(v, int) and t.datatype in (None, "xsd:integer"):
            return str(v)
        if isinstance(v, float) and t.datatype in (None, "xsd:decimal"):
            r = round(v, 4)
            return f"{r:.4f}".rstrip("0").rstrip(".") + ("" if "." in f"{r:.4f}".rstrip("0").rstrip(".") else ".0")
        s = str(v).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
        if t.lang:
            return f'"{s}"@{t.lang}'
        if t.datatype and t.datatype != "xsd:string":
            return f'"{s}"^^{t.datatype}'
        return f'"{s}"'
    return str(t)


def write_turtle(triples: Iterable[Triple], header: str = "") -> str:
    """Turtle grouped by subject, with the standard prefixes."""
    by: dict[object, list[tuple[object, object]]] = defaultdict(list)
    for s, p, o in triples:
        by[s].append((p, o))
    out = [f"# {line}" for line in header.splitlines()] + [f"@prefix {p}: <{ns}> ." for p, ns in PREFIXES.items()] + [""]
    for s in sorted(by, key=str):
        po = sorted(by[s], key=lambda x: (x[0] != TYPE, str(x[0]), str(x[1])))
        lines: list[str] = []
        cur = None
        for p, o in po:
            pp = "a" if p == TYPE else p
            if p == cur:
                lines[-1] += f", {_fmt(o)}"
            else:
                lines.append(f"    {pp} {_fmt(o)}")
                cur = p
        out.append(f"{s}\n" + " ;\n".join(lines) + " .\n")
    return "\n".join(out)


# ---------------------------------------------------------------------------------------------- reasoning
def _list(items: dict[str, list], node: object) -> list:
    out = []
    while node != "rdf:nil" and node in items:
        firsts = [o for p, o in items[node] if p == "rdf:first"]
        rests = [o for p, o in items[node] if p == "rdf:rest"]
        if not firsts:
            break
        out.append(firsts[0])
        node = rests[0] if rests else "rdf:nil"
    return out


def reason(triples: Iterable[Triple], max_rounds: int = 12) -> tuple[set[Triple], dict]:
    """OWL 2 RL subset closure. Returns (all triples, stats)."""
    T: set[Triple] = set(triples)
    asserted = len(T)
    by_s: dict[object, list] = defaultdict(list)
    for s, p, o in T:
        by_s[s].append((p, o))

    # the schema (it does not change while reasoning over instances)
    def objs(s, p):
        return [o for pp, o in by_s.get(s, []) if pp == p]

    sub_c: dict[str, set[str]] = defaultdict(set)
    sub_p: dict[str, set[str]] = defaultdict(set)
    inverse: dict[str, set[str]] = defaultdict(set)
    symmetric, transitive = set(), set()
    domain, rng = defaultdict(set), defaultdict(set)
    inter: list[tuple[str, list]] = []  # (class, [members]) for C == intersectionOf(...)
    svf: dict[object, tuple[str, str]] = {}  # restriction node -> (property, class)
    for s, p, o in list(T):
        if p == SUBCLASS:
            sub_c[s].add(o)
        elif p == SUBPROP:
            sub_p[s].add(o)
        elif p == "owl:inverseOf":
            inverse[s].add(o)
            inverse[o].add(s)
        elif p == TYPE and o == "owl:SymmetricProperty":
            symmetric.add(s)
        elif p == TYPE and o == "owl:TransitiveProperty":
            transitive.add(s)
        elif p == "rdfs:domain":
            domain[s].add(o)
        elif p == "rdfs:range":
            rng[s].add(o)
        elif p == "owl:equivalentClass":
            for a, b in ((s, o), (o, s)):
                inter_list = objs(b, "owl:intersectionOf")
                if inter_list:
                    inter.append((a, _list(by_s, inter_list[0])))
                elif not str(a).startswith("_:") and not str(b).startswith("_:"):
                    sub_c[a].add(b)
        elif p == "owl:someValuesFrom":
            prop = objs(s, "owl:onProperty")
            if prop:
                svf[s] = (prop[0], o)

    def closure(g: dict[str, set[str]]) -> dict[str, set[str]]:
        out = {}
        for k in list(g):
            seen, stack = set(), list(g[k])
            while stack:
                x = stack.pop()
                if x in seen:
                    continue
                seen.add(x)
                stack.extend(g.get(x, ()))
            out[k] = seen
        return out

    sup_c, sup_p = closure(sub_c), closure(sub_p)
    for k, v in sup_c.items():  # scm-sco
        for c in v:
            T.add((k, SUBCLASS, c))
    for k, v in sup_p.items():
        for c in v:
            T.add((k, SUBPROP, c))
    schema_props = {TYPE, SUBCLASS, SUBPROP, "owl:inverseOf", "owl:equivalentClass", "rdfs:domain", "rdfs:range",
                    "owl:onProperty", "owl:someValuesFrom", "owl:intersectionOf", "rdf:first", "rdf:rest"}
    rounds = 0
    for rounds in range(1, max_rounds + 1):
        new: set[Triple] = set()
        types: dict[object, set] = defaultdict(set)
        by_p: dict[str, list[tuple]] = defaultdict(list)
        for s, p, o in T:
            if p == TYPE:
                types[s].add(o)
            elif p not in schema_props:
                by_p[p].append((s, o))
        for s, cs in types.items():  # cax-sco
            for c in list(cs):
                for d in sup_c.get(c, ()):
                    if d not in cs:
                        new.add((s, TYPE, d))
        for p, pairs in by_p.items():
            for s, o in pairs:
                for q in sup_p.get(p, ()):  # prp-spo1
                    new.add((s, q, o))
                if not isinstance(o, Lit):
                    for q in inverse.get(p, ()):  # prp-inv
                        new.add((o, q, s))
                    if p in symmetric:  # prp-symp
                        new.add((o, p, s))
                    for c in rng.get(p, ()):  # prp-rng
                        new.add((o, TYPE, c))
                for c in domain.get(p, ()):  # prp-dom
                    new.add((s, TYPE, c))
            if p in transitive:  # prp-trp
                nxt = defaultdict(set)
                for s, o in pairs:
                    nxt[s].add(o)
                for s, o in pairs:
                    for o2 in nxt.get(o, ()):
                        if o2 != s:
                            new.add((s, p, o2))
        for r, (prop, cls) in svf.items():  # cls-svf1
            for s, o in by_p.get(prop, ()):
                if cls == "owl:Thing" or cls in types.get(o, ()):
                    new.add((s, TYPE, r))
        for c, members in inter:  # cls-int1 / cls-int2
            if not members:
                continue
            cand = None
            for m in members:
                have = {s for s, cs in types.items() if m in cs}
                cand = have if cand is None else cand & have
            for s in cand or ():
                new.add((s, TYPE, c))
            for s, cs in types.items():
                if c in cs:
                    for m in members:
                        if not str(m).startswith("_:"):
                            new.add((s, TYPE, m))
        new -= T
        if not new:
            break
        T |= new
    # restriction memberships are bookkeeping: keep named classes only
    T = {t for t in T if not (t[1] == TYPE and str(t[2]).startswith("_:"))}
    return T, {"asserted": asserted, "total": len(T), "inferred": len(T) - asserted, "rounds": rounds}


# ---------------------------------------------------------------------------------------------- rdflib bridge
def have_rdflib() -> bool:
    try:
        import rdflib  # noqa: F401
        return True
    except ImportError:
        return False


def to_rdflib(triples: Iterable[Triple]):
    """An rdflib Graph of the triples (pip install rdflib)."""
    import rdflib
    from rdflib import BNode, Literal, URIRef
    from rdflib.namespace import XSD

    g = rdflib.Graph()
    for p, ns in PREFIXES.items():
        g.bind(p, rdflib.Namespace(ns))
    bn: dict[str, BNode] = {}

    def node(t):
        if isinstance(t, Lit):
            dt = None
            if t.datatype:
                pfx, local = t.datatype.split(":", 1)
                dt = URIRef(PREFIXES[pfx] + local) if pfx in PREFIXES else XSD.string
            return Literal(t.value, datatype=dt, lang=t.lang) if not t.lang else Literal(t.value, lang=t.lang)
        t = str(t)
        if t.startswith("_:"):
            return bn.setdefault(t, BNode())
        if t.startswith("<"):
            return URIRef(t[1:-1])
        pfx, local = t.split(":", 1)
        return URIRef(PREFIXES[pfx] + local)

    for s, p, o in triples:
        g.add((node(s), node(p), node(o)))
    return g


def sparql(triples_or_graph, query: str) -> dict:
    """Run SPARQL with rdflib: {"vars": [...], "rows": [{var: value}]} (SELECT) or {"boolean": bool} (ASK)."""
    if not have_rdflib():
        raise RuntimeError("SPARQL on the server needs rdflib: pip install rdflib owlrl. (The web page runs SPARQL itself.)")
    import rdflib

    g = triples_or_graph if isinstance(triples_or_graph, rdflib.Graph) else to_rdflib(triples_or_graph)
    head = "\n".join(f"PREFIX {p}: <{ns}>" for p, ns in PREFIXES.items() if f"PREFIX {p}:" not in query)
    res = g.query(head + "\n" + query)
    if res.type == "ASK":
        return {"boolean": bool(res.askAnswer)}
    vars_ = [str(v) for v in res.vars]
    rows = []
    for r in res:
        rows.append({v: (None if r[i] is None else (r[i].toPython() if isinstance(r[i], rdflib.Literal) else g.namespace_manager.normalizeUri(r[i])))
                     for i, v in enumerate(vars_)})
    return {"vars": vars_, "rows": rows}


def owlrl_closure(g) -> None:
    """Full OWL 2 RL closure of an rdflib Graph, in place (pip install owlrl)."""
    import owlrl

    owlrl.DeductiveClosure(owlrl.OWLRL_Semantics).expand(g)


_REFLEXIVE_NOISE = {"owl:sameAs", "owl:equivalentClass", "owl:equivalentProperty", SUBCLASS, SUBPROP}


def from_rdflib(g) -> set[Triple]:
    """The rdflib Graph back as this module's triples, minus OWL 2 RL bookkeeping.

    owlrl works in generalized RDF, so its closure also holds literal-subject triples and the reflexive
    axioms (x owl:sameAs x, C subClassOf C ...). Those say nothing about the site and are dropped, along with
    rdf:type owl:Thing, so the result is comparable with the built-in reasoner's closure.
    """
    import rdflib

    by_ns = sorted(((ns, p) for p, ns in PREFIXES.items()), key=lambda x: -len(x[0]))

    def name(u) -> str:
        u = str(u)
        for ns, p in by_ns:
            if u.startswith(ns) and re.fullmatch(r"[\w.-]*", u[len(ns):]):
                return f"{p}:{u[len(ns):]}"
        return f"<{u}>"

    def term(t):
        if isinstance(t, rdflib.BNode):
            return f"_:{t}"
        if isinstance(t, rdflib.Literal):
            if t.language:
                return Lit(str(t), None, t.language)
            dt = name(t.datatype) if t.datatype else None
            v = t.toPython()
            return Lit(str(t) if isinstance(v, rdflib.Literal) else v, None if dt == "xsd:string" else dt)
        return name(t)

    out: set[Triple] = set()
    for s, p, o in g:
        if isinstance(s, rdflib.Literal):
            continue
        S, P, O = term(s), term(p), term(o)
        if (P in _REFLEXIVE_NOISE and S == O) or (P == TYPE and O == "owl:Thing"):
            continue
        out.add((S, P, O))
    return out


def iter_terms(triples: Iterable[Triple]) -> Iterator[object]:
    for t in triples:
        yield from t
