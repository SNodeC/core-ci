"""Cost model for wave closure. The independent oracle scans the full fixture."""
from collections import Counter
import json
from time import perf_counter_ns
import tracemalloc


def simulate(closed, count, breadth, changes):
    # Members have parent paths with two ancestors. First and last owners may differ.
    old = {root: set() for root in range(closed)}
    old.update({closed+i: {(i, j) for j in range(breadth)} for i in range(count)})
    moves = [(closed+i, closed+count, old[closed+i]) for i in range(changes)]
    new = {root: members.copy() for root, members in old.items()}
    new[closed+count] = set()
    new[closed+count+1] = set()
    for before, after, members in moves:
        new[before] -= members
        new[after] |= members
    created = new.keys() - old.keys()
    expected = {root for root, members in new.items() if not members and (root in created or old[root])}

    def affected():
        delta = Counter()
        for before, after, members in moves:
            for _ in members:
                delta[before] -= 1
                delta[after] += 1
        return {r for r in delta.keys() | created if not (len(old.get(r, ())) + delta[r])}

    def all_open():
        candidates = created | {r for r in old if old[r]}
        return {r for r in candidates if not sum(1 for _ in new[r])}

    result = dict(closed=closed, open=count, members=count*breadth, changed=changes, writes=len(expected),
                  A_discovery=2*changes*breadth, A_roots=len({x for a,b,_ in moves for x in (a,b)} | created),
                  B_discovery=len(old), B_roots=count+2, B_members=count*breadth,
                  A_ancestor_steps=4*changes*breadth)
    for name, run in [('A',affected), ('B',all_open)]:
        assert run() == expected
        start = perf_counter_ns()
        for _ in range(50):
            run()
        result[name+'_ns'] = (perf_counter_ns()-start)//50
        tracemalloc.start()
        run()
        result[name+'_peak_bytes'] = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
    print(json.dumps(result))


if __name__ == '__main__':
    for history in (0, 1000, 50000):
        for case in [(4,3,2), (1000,8,3), (1000,8,1000), (1,10000,1)]:
            simulate(history,*case)
