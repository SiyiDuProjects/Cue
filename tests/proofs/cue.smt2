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
