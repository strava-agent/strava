"""Sandbox harness for Python strategies.

Started with `python -I -S` (isolated mode, no site packages) and an empty environment. Creator
code runs with a restricted __builtins__ (no open, import, eval, exec, compile, input, globals).
This is defence in depth only: production runs this harness inside a locked-down container
(no network namespace, read-only rootfs, seccomp, cgroup CPU/memory limits). See docs/security.md.
"""
import json
import sys

MAX_LOGS = 200
FEE_BPS = 30
LIMITS = {"maxPositionSizePct": 50, "maxOpenPositions": 10, "maxStopLossPct": 50, "maxTakeProfitPct": 500}

SAFE_BUILTINS = {
    name: __builtins__[name] if isinstance(__builtins__, dict) else getattr(__builtins__, name)
    for name in (
        "abs", "all", "any", "bool", "dict", "enumerate", "filter", "float", "int", "len", "list",
        "map", "max", "min", "range", "round", "set", "sorted", "str", "sum", "tuple", "zip",
        "isinstance", "Exception", "ValueError", "KeyError", "None", "True", "False",
    )
    if (name in __builtins__ if isinstance(__builtins__, dict) else hasattr(__builtins__, name))
}


def clamp(value, fallback, lo, hi):
    try:
        return min(hi, max(lo, float(value)))
    except (TypeError, ValueError):
        return fallback


def normalize(cfg):
    cfg = cfg if isinstance(cfg, dict) else {}
    risk = cfg.get("risk") or {}
    exit_ = cfg.get("exit") or {}
    return {
        "positionSizePct": clamp(risk.get("positionSizePct"), 10, 0.5, LIMITS["maxPositionSizePct"]),
        "maxOpenPositions": int(clamp(risk.get("maxOpenPositions"), 3, 1, LIMITS["maxOpenPositions"])),
        "takeProfitPct": clamp(exit_.get("takeProfitPct"), 20, 0.5, LIMITS["maxTakeProfitPct"]),
        "stopLossPct": clamp(exit_.get("stopLossPct"), 8, 0.5, LIMITS["maxStopLossPct"]),
    }


def main():
    payload = json.loads(sys.stdin.read())
    logs = []

    def log(message, level="info"):
        if len(logs) < MAX_LOGS:
            logs.append({"level": level, "message": str(message)[:500]})

    scope = {"__builtins__": SAFE_BUILTINS}
    try:
        exec(compile(payload["source"], "strategy.py", "exec"), scope)  # noqa: S102 - sandboxed by design
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"Compile/load error: {error}", "logs": logs, "signals": [], "config": None}))
        return
    on_bar = scope.get("on_bar")
    if not callable(on_bar):
        print(json.dumps({"ok": False, "error": "Strategy must define on_bar(ctx).", "logs": logs, "signals": [], "config": None}))
        return
    config = scope.get("config") if isinstance(scope.get("config"), dict) else {}
    cfg = normalize(config)
    cash, positions, signals = 1.0, {}, []

    for bar, row in enumerate(payload["bars"]):
        prices = [m["price"] if m else None for m in row]
        for i, m in enumerate(row):
            p = positions.get(i)
            if m and p:
                change = (m["price"] / p["entry"] - 1) * 100
                if change >= cfg["takeProfitPct"] or change <= -cfg["stopLossPct"]:
                    cash += p["qty"] * m["price"] * (1 - FEE_BPS / 10_000)
                    del positions[i]
        equity = cash + sum(p["qty"] * (prices[i] or p["entry"]) for i, p in positions.items())
        for i, m in enumerate(row):
            if not m:
                continue
            p = positions.get(i)
            ctx = {
                "token": payload["tokens"][i],
                "metrics": dict(m),
                "position": None if not p else {"entryPrice": p["entry"], "qty": p["qty"], "pnlPct": (m["price"] / p["entry"] - 1) * 100, "barsHeld": bar - p["bar"]},
                "bar": bar,
                "log": log,
            }
            try:
                result = on_bar(ctx)
            except Exception as error:  # noqa: BLE001
                log(f"bar {bar}: {error}", "error")
                continue
            if not result:
                continue
            action = result.get("action") if isinstance(result, dict) else None
            if action not in ("buy", "sell"):
                log(f"ignored invalid action {action!r}", "warn")
                continue
            signals.append({"bar": bar, "tokenIndex": i, "action": action, "reason": str(result.get("reason", ""))[:80]})
            if action == "buy" and i not in positions and len(positions) < cfg["maxOpenPositions"]:
                spend = min(cash, equity * cfg["positionSizePct"] / 100)
                if spend > 0:
                    cash -= spend
                    positions[i] = {"entry": m["price"], "qty": spend * (1 - FEE_BPS / 10_000) / m["price"], "bar": bar}
            elif action == "sell" and i in positions:
                cash += positions[i]["qty"] * m["price"] * (1 - FEE_BPS / 10_000)
                del positions[i]

    print(json.dumps({"ok": True, "error": None, "logs": logs, "signals": signals, "config": config}))


if __name__ == "__main__":
    main()
