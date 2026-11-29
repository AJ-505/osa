---- MODULE Booking ----
EXTENDS Naturals, FiniteSets
CONSTANTS People, Seats
VARIABLES pc, target, booked
vars == <<pc, target, booked>>
Init == /\ pc = [p \in People |-> "idle"]
        /\ target = [p \in People |-> "none"]
        /\ booked = {}
Free(s) == ~\E q \in People : <<q, s>> \in booked
Check(p, s) == /\ pc[p] = "idle"
               /\ Free(s)
               /\ pc' = [pc EXCEPT ![p] = "checked"]
               /\ target' = [target EXCEPT ![p] = s]
               /\ UNCHANGED booked
Book(p) == /\ pc[p] = "checked"
           /\ Free(target[p])
           /\ booked' = booked \cup {<<p, target[p]>>}
           /\ pc' = [pc EXCEPT ![p] = "done"]
           /\ UNCHANGED target
GiveUp(p) == /\ pc[p] = "checked"
             /\ ~Free(target[p])
             /\ pc' = [pc EXCEPT ![p] = "done"]
             /\ UNCHANGED <<target, booked>>
Next == \E p \in People : (\E s \in Seats : Check(p, s)) \/ Book(p) \/ GiveUp(p)
Spec == Init /\ [][Next]_vars
NoDoubleBooking == \A s \in Seats : Cardinality({q \in People : <<q, s>> \in booked}) <= 1
OneSeatEach == \A p \in People : Cardinality({s \in Seats : <<p, s>> \in booked}) <= 1
====
