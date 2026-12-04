;;; Open Reality Twin: expert rules over the scan's knowledge graph (CLIPS 6.4, run with clipspy).
;;; Facts come from the graph: one (element ...) per segmented object, (over ...) for an MEP element over
;;; something in plan with the vertical clearance between them, (in-aisle ...), and (aisle ...) with the
;;; lowest MEP underside over it. Each rule asserts (finding ...) facts, which go back into the knowledge
;;; graph as ort:Finding nodes. The thresholds are the defglobals below (the Python fallback reads them too).

(defglobal
  ?*near-capacity* = 0.9        ; rack utilization at or above this: near capacity
  ?*under-used* = 0.5           ; rack utilization below this: under-used
  ?*sprinkler-clearance-ft* = 1.5  ; NFPA 13: 18 in below standard spray deflectors
  ?*floor-stack-ft* = 4.0       ; a floor load taller than this: check stacking stability
  ?*aisle-headroom-ft* = 22.0)  ; lift-truck mast plus load

(deftemplate element
  (slot id) (slot class)
  (slot bottom (default 0.0)) (slot top (default 0.0)) (slot height (default 0.0))
  (slot host (default none)) (slot kind (default none))
  (slot utilization (default -1.0))
  (slot stray (default FALSE)))

(deftemplate over (slot upper) (slot lower) (slot clearance))
(deftemplate in-aisle (slot id) (slot aisle))
(deftemplate aisle (slot id) (slot lowest (default 999.0)) (slot by (default none)))
(deftemplate finding (slot rule) (slot about) (slot other (default none)) (slot severity) (slot message))

(defrule rack-near-capacity
  (element (id ?r) (class rack) (utilization ?u&:(>= ?u ?*near-capacity*)))
  =>
  (assert (finding (rule rack-near-capacity) (about ?r) (severity warning)
                   (message (str-cat ?r " is " (round (* 100 ?u)) "% full")))))

(defrule rack-under-used
  (element (id ?r) (class rack) (utilization ?u&:(>= ?u 0)&:(< ?u ?*under-used*)))
  =>
  (assert (finding (rule rack-under-used) (about ?r) (severity info)
                   (message (str-cat ?r " is only " (round (* 100 ?u)) "% full")))))

(defrule empty-pallet
  (element (id ?p) (class pallet))
  (not (element (class load) (host ?p)))
  =>
  (assert (finding (rule empty-pallet) (about ?p) (severity info)
                   (message (str-cat ?p " has no load on it")))))

(defrule sprinkler-clearance
  (element (id ?s) (class sprinkler))
  (over (upper ?s) (lower ?l) (clearance ?c&:(< ?c ?*sprinkler-clearance-ft*)))
  (element (id ?l) (class load))
  =>
  (assert (finding (rule sprinkler-clearance) (about ?l) (other ?s) (severity high)
                   (message (str-cat ?l " is " (round (* 12 ?c)) " in below sprinkler " ?s "; 18 in required")))))

(defrule tall-floor-stack
  (element (id ?l) (class load) (kind pallet) (height ?h&:(> ?h ?*floor-stack-ft*)))
  =>
  (assert (finding (rule tall-floor-stack) (about ?l) (severity warning)
                   (message (str-cat ?l " stands " (/ (round (* 10 ?h)) 10) " ft tall on the floor: check stacking stability")))))

(defrule obstruction-in-aisle
  (in-aisle (id ?o) (aisle ?a))
  (element (id ?o) (class ?c&pallet|load|equipment|object|furniture))
  =>
  (assert (finding (rule obstruction-in-aisle) (about ?o) (other ?a) (severity warning)
                   (message (str-cat ?o " (" ?c ") stands in aisle " ?a)))))

(defrule low-aisle-headroom
  (aisle (id ?a) (lowest ?z&:(< ?z ?*aisle-headroom-ft*)) (by ?m))
  =>
  (assert (finding (rule low-aisle-headroom) (about ?a) (other ?m) (severity warning)
                   (message (str-cat "Aisle " ?a " has " (/ (round (* 10 ?z)) 10) " ft of headroom under " ?m)))))

(defrule stray-mep-element
  (element (id ?m) (class ?c) (stray TRUE))
  =>
  (assert (finding (rule stray-mep-element) (about ?m) (severity warning)
                   (message (str-cat ?m " (" ?c ") is not connected to the rest of its system")))))
