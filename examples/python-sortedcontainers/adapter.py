import os
from threading import Lock

from sortedcontainers import SortedList


class SortedListAdapter:
    def __init__(self):
        self.include_upper = os.environ.get("CANON_SORTEDLIST_MUTATE_RANGE") != "1"

    def init(self, _atoms, _handles):
        return SortedList(), Lock()

    def hydrate(self, snapshot, _handles):
        return SortedList(snapshot.state["items"]), Lock()

    def project(self, driver, _handles):
        values, lock = driver
        with lock:
            return {"state": {"items": list(values)}}

    def step(self, driver, call, _handles):
        values, lock = driver
        with lock:
            return {"action": call["action"], "result": self._apply(values, call)}

    def _apply(self, values, call):
        args = call["args"]
        match call["action"]:
            case "add_value":
                return values.add(args["value"])
            case "discard_value":
                return values.discard(args["value"])
            case "remove_value":
                try:
                    values.remove(args["value"])
                except ValueError:
                    return {"ok": False, "value": "missing_value"}
                return {"ok": True, "value": None}
            case "pop_value":
                try:
                    return {"ok": True, "value": values.pop(args["index"])}
                except IndexError:
                    return {"ok": False, "value": "out_of_bounds"}
            case "bisect_left_of":
                return values.bisect_left(args["value"])
            case "bisect_right_of":
                return values.bisect_right(args["value"])
            case "count_value":
                return values.count(args["value"])
            case "between":
                return list(values.irange(args["lo"], args["hi"], (True, self.include_upper)))
            case action:
                raise ValueError(f"Unknown action: {action}")
