; Run with z3 tests/proofs/cue.smt2. Each check looks for a counterexample.
(set-logic QF_AUFLIA)

; Store.queueRemote/remoteAfter/finishRemote/image, for one immutable command ID.
; 0 absent, 1 queued, 2 running, 3 completed, 4 failed. No row deletion or ID reuse.
; Other rows, the FIFO limit, and transport timing can prevent an eligible claim.
(define-fun claimInvariant ((s Int) (count Int)) Bool
  (and (<= 0 s 4) (<= 0 count 1) (=> (<= s 1) (= count 0))))
(push)
(assert (not (claimInvariant 0 0)))
(check-sat)
(pop)
(declare-const s Int)
(declare-const count Int)
(declare-const op Int) ; 0 enqueue, 1 claim, 2 finish, 3 fail, 4 save screenshot
(declare-const owner Int)
(declare-const generation Int)
(declare-const currentHeartbeat Bool)
(declare-const fresh Bool)
(declare-const picked Bool)
(define-fun claim () Bool
  (and (= op 1) (= s 1) (= generation owner) currentHeartbeat fresh picked))
(define-fun nextStatus () Int
  (ite (and (= op 0) (= s 0)) 1
  (ite claim 2
  (ite (and (= s 2) (or (= op 2) (= op 3))) (ite (= op 2) 3 4)
  (ite (and (= op 4) (> s 0)) 3 s)))))
(push)
(assert (claimInvariant s count))
(assert (not (claimInvariant nextStatus (+ count (ite claim 1 0)))))
(check-sat)
(pop)

; readContext creates a new cursor after original reads AND the DB batch succeed.
; Sets encode image IDs and may have arbitrary size. The old immutable row stays put.
(declare-const seen (Array Int Bool))
(declare-const selected (Array Int Bool))
(declare-const published Bool)
(declare-const id Int)
(define-fun seenNext ((k Int)) Bool
  (or (select seen k) (and published (select selected k))))
(push)
(assert (or (and (select seen id) (not (seenNext id)))
            (and (not (select seen id)) (seenNext id)
                 (not (and published (select selected id))))))
(check-sat)
(pop)

; PCMQueue.append, for whole PCM16 frames. The retained suffix of the input has
; min(input,capacity) bytes. 'evicted' is the sum removed from earlier frames.
(declare-const capacity Int)
(declare-const input Int)
(declare-const kept Int)
(declare-const dropped Int)
(declare-const evicted Int)
(define-fun added () Int (ite (< input capacity) input capacity))
(define-fun keptNext () Int (+ (- kept evicted) added))
(define-fun lostNext () Int (+ dropped evicted (- input added)))
(push)
(assert (and (> capacity 0) (= (mod capacity 2) 0) (>= input 0)
  (<= 0 kept capacity) (>= dropped 0) (<= 0 evicted kept)))
(assert (not (= (+ keptNext lostNext) (+ kept dropped input))))
(check-sat)
(pop)

; For each generation-qualified stream, direct.boundary sends the cutoff commit
; before releasing held PCM. An ordinal is assigned on ordered commit confirmation.
; A later commit receives cutoff + k, k >= 1. The server compares this same lane.
(declare-const cutoff Int)
(declare-const k Int)
(push)
(assert (and (>= cutoff 0) (> k 0) (<= (+ cutoff k) cutoff)))
(check-sat)
(pop)

; saveUtterance and Store.latest, for one (timeline, utterance ID). A value of
; zero means absent; positive integers distinguish immutable snapshot payloads.
; 'highest' models MAX(revision), or zero for no rows. The witness is an arbitrary
; positive revision, so the induction step applies to every row simultaneously.
(declare-const rows (Array Int Int))
(declare-const highest Int)
(declare-const witness Int)
(declare-const revision Int)
(declare-const payload Int)
(define-fun latestInvariant ((r (Array Int Int)) (h Int) (w Int)) Bool
  (and (>= h 0)
       (=> (> h 0) (> (select r h) 0))
       (=> (> (select r w) 0) (<= w h))))
(push)
(assert (> witness 0))
(assert (not (latestInvariant ((as const (Array Int Int)) 0) 0 witness)))
(check-sat)
(pop)
(define-fun insertRevision () Bool
  (and (= generation owner) (= (select rows revision) 0)))
(define-fun rowsNext () (Array Int Int)
  (ite insertRevision (store rows revision payload) rows))
(define-fun highestNext () Int
  (ite (and insertRevision (> revision highest)) revision highest))
(push)
(assert (and (> revision 0) (> witness 0) (> payload 0)
             (>= (select rows revision) 0)
             (latestInvariant rows highest witness)
             (latestInvariant rows highest revision)))
(assert (or (not (latestInvariant rowsNext highestNext witness))
            (< highestNext highest)
            (and (> (select rows witness) 0)
                 (not (= (select rowsNext witness) (select rows witness))))
            (and (not (= owner generation)) (not (= rowsNext rows)))))
(check-sat)
(pop)

; SQLite evaluates the named replacement and its quota predicates in the
; same statement. T and C describe the catalog excluding the target name.
(declare-const otherCount Int)
(declare-const otherChars Int)
(declare-const oldChars Int)
(declare-const addedChars Int)
(declare-const existed Bool)
(declare-const matchesRevision Bool)
(define-fun materialOK ((n Int) (chars Int)) Bool
  (and (<= 0 n 20) (<= 0 chars 300000)))
(define-fun beforeCount () Int (+ otherCount (ite existed 1 0)))
(define-fun admitMaterial () Bool
  (and matchesRevision (< otherCount 20) (<= (+ otherChars addedChars) 300000)))
(push)
(assert (not (materialOK 0 0)))
(check-sat)
(pop)
(push)
(assert (and (>= otherCount 0) (>= otherChars 0) (>= oldChars 0) (>= addedChars 0)
             (materialOK beforeCount (+ otherChars oldChars))))
(assert (not (materialOK (ite admitMaterial (+ otherCount 1) beforeCount)
                         (+ otherChars (ite admitMaterial addedChars oldChars)))))
(check-sat)
(pop)

; Each atomic answer write chooses max(wall clock, previous maximum + 1).
; Poll readers advance only to a value already returned by the database.
(declare-const wall Int)
(declare-const largest Int)
(declare-const after Int)
(define-fun stamped () Int (ite (> wall largest) wall (+ largest 1)))
(push)
(assert (and (>= largest 0) (<= after largest)))
(assert (or (<= stamped after) (< stamped wall)))
(check-sat)
(pop)

; A final JSON result has an identical skeleton with empty base64 strings.
; Standard base64 symbols never need JSON escaping. They are one byte per
; symbol; four symbols encode each complete or partial group of three bytes.
(declare-const payloadBytes Int)
(declare-const skeletonBytes Int)
(declare-const groups Int)
(declare-const remainder Int)
(define-fun padded () Int (* 4 (div (+ payloadBytes 2) 3)))
(push)
(assert (and (>= groups 0) (<= 0 remainder 2) (>= skeletonBytes 0)
             (= payloadBytes (+ (* 3 groups) remainder))))
(assert (not (= (+ skeletonBytes padded)
                (+ skeletonBytes (* 4 groups) (ite (= remainder 0) 0 4)))))
(check-sat)
(pop)

; In a stable pending list, with N >= 8, polling starts at the previous
; start plus 8 and reads eight consecutive positions modulo N. Any position
; at distance d (< N) is polled in batch floor(d/8).
(declare-const n Int)
(declare-const start Int)
(declare-const d Int)
(define-fun wrap ((x Int)) Int (ite (>= x n) (- x n) x))
(push)
(assert (and (>= n 8) (<= 0 start) (< start n) (<= 0 d) (< d n)))
(assert (not (= (wrap (+ start d))
                (wrap (+ start (* 8 (div d 8)) (mod d 8))))))
(check-sat)
(pop)

; A delayed media completion mutates the active session only while its
; epoch still matches. Epochs advance on cancellation, stop and disconnect.
(declare-const capturedEpoch Int)
(declare-const activeEpoch Int)
(declare-const currentMedia Int)
(declare-const completedMedia Int)
(push)
(assert (> activeEpoch capturedEpoch))
(assert (not (= (ite (= activeEpoch capturedEpoch) completedMedia currentMedia)
                currentMedia)))
(check-sat)
(pop)

; PCM FIFO transfer: when outgoing is empty, reverse the n incoming frames
; into outgoing and pop from its last index. k is any number already popped.
(declare-const frames (Array Int Int))
(declare-const alreadyPopped Int)
(define-fun reversedFrame ((i Int)) Int (select frames (- n 1 i)))
(push)
(assert (and (> n 0) (<= 0 alreadyPopped) (< alreadyPopped n)))
(assert (not (= (reversedFrame (- n 1 alreadyPopped)) (select frames alreadyPopped))))
(check-sat)
(pop)

; Using the incoming length as potential, transferring n frames can be
; charged to the n earlier appends. A pop costs one plus that transfer.
(push)
(assert (> n 0))
(assert (> (+ (+ n 1) (- 0 n)) 1))
(check-sat)
(pop)

; Competing historical reads start together only if their combined upper
; bounds fit the remaining budget. Bounds cover decoded replay cost even
; when the stored JSON has escaped Unicode or contains image URLs.
(declare-const budgetUsed Int)
(declare-const reserved Int)
(declare-const otherCost Int)
(declare-const nextBound Int)
(declare-const nextCost Int)
(push)
(assert (and (<= 0 otherCost reserved) (<= 0 nextCost nextBound)
             (>= budgetUsed 0) (<= (+ budgetUsed reserved nextBound) 180000)))
(assert (> (+ budgetUsed otherCost nextCost) 180000))
(check-sat)
(pop)
