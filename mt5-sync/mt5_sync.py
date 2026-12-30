#!/usr/bin/env python3
"""
MT5 -> TradeNote auto-sync bridge.

Pulls closed deals from a running MetaTrader 5 terminal, rebuilds them into the
"Trade History Report" XLSX layout that TradeNote's MetaTrader5 importer expects,
and pushes them to the TradeNote /api/trades endpoint.

Designed to be run on a schedule (Windows Task Scheduler) on the same machine
as the MT5 terminal. See README.md.
"""

import base64
import configparser
import datetime as dt
import io
import json
import os
import smtplib
import subprocess
import sys
import time
from email.message import EmailMessage

import requests

# Optional: the MetaTrader5 package is a Windows-only wheel bound to
# terminal64.dll, so it simply cannot be installed on macOS or Linux. Its absence
# is not fatal -- the bridge backend below reads the same data from a file the
# TradeNoteExport EA writes from inside the terminal, which works everywhere.
try:
    import MetaTrader5 as mt5
except ImportError:
    mt5 = None

import openpyxl


HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.ini")
STATE_PATH = os.path.join(HERE, "state.json")
BRIDGE_FILENAME = "tradenote_deals.json"
# How old the EA's file may be before the terminal counts as not running. The EA
# rewrites every 15s by default, so a minute of silence means it stopped.
BRIDGE_STALE_SECONDS = 90

# MT5 enum values, hard-coded so the rest of this file compares against them
# without needing the MetaTrader5 module imported. These are fixed parts of the
# MQL5 API (ENUM_DEAL_TYPE / ENUM_DEAL_ENTRY) and are what the EA writes out.
DEAL_TYPE_BUY = 0
DEAL_TYPE_SELL = 1
DEAL_TYPE_BALANCE = 2
DEAL_ENTRY_IN = 0
DEAL_ENTRY_OUT = 1

# ENUM_ORDER_TYPE, for orders that are RESTING rather than filled. 0/1 are the
# market buy/sell an order briefly holds while executing and never appear in
# orders_get(), so only the pending kinds are named here. The label is what the
# terminal itself calls each one, so the UI needs no second mapping.
PENDING_ORDER_TYPES = {
    2: ("buy", "Buy limit"),
    3: ("sell", "Sell limit"),
    4: ("buy", "Buy stop"),
    5: ("sell", "Sell stop"),
    6: ("buy", "Buy stop limit"),
    7: ("sell", "Sell stop limit"),
}


def log(msg):
    print(f"[{dt.datetime.now():%Y-%m-%d %H:%M:%S}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# Backends
#
# Two ways to reach MT5, exposing the same handful of methods the rest of this
# file already calls on the MetaTrader5 module, so nothing downstream changes:
#
#   NativeBackend  Windows only. The MetaTrader5 package talking to the terminal
#                  directly. Unchanged behaviour.
#   BridgeBackend  Any platform. Reads the JSON that mql5/TradeNoteExport.mq5
#                  writes from inside the terminal. This is what makes macOS
#                  work at all: the Python package cannot be installed there, so
#                  the terminal pushes data out instead of Python reaching in.
# ---------------------------------------------------------------------------

class _Obj:
    """Attribute view over a dict, so bridge rows read like MetaTrader5's named
    tuples (d.time, d.type, d.profit, ...) and the existing code is agnostic."""

    def __init__(self, data):
        self.__dict__.update(data)


# Broker clocks are not UTC. MT5 reports every time -- deals, positions, the
# account snapshot -- in SERVER time, so on a UTC+3 broker a trade that happened at
# 09:41 UTC comes back reading 12:41. Those numbers then travel downstream as if
# they were real unix timestamps, which puts every trade three hours into the
# future and displays it three hours late in the app.
#
# So the offset is subtracted HERE, at the one boundary where MT5 data enters, and
# everything past this point is true UTC: the XLSX, the account snapshot, the live
# feed and the state watermark all become consistent at once. Fixing it further
# downstream would mean applying the same correction in several places and getting
# one of them wrong.
def broker_time_to_utc(ts, offset_seconds):
    """A broker-clock timestamp as a true unix timestamp."""
    try:
        return int(ts) - int(offset_seconds or 0)
    except (TypeError, ValueError):
        return ts


# --- Trusting the offset ----------------------------------------------------------
# Every timestamp that enters TradeNote passes through the offset above, so a wrong
# offset is not a cosmetic error: it moves every trade in the push to the wrong time
# and, past midnight, to the wrong DAY -- where the importer, which upserts by day,
# then keeps it alongside the correct copy forever.
#
# That happened. Both ways of measuring the offset read the time of the LAST TICK
# (MQL5's TimeCurrent(), the native package's tick.time), and the last tick is not
# "now" whenever quotes have stopped: MT5 closed overnight and reopened at 15:58 had
# the EA export at 15:59:06, before the first new tick, with TimeCurrent() still at
# 03:07. The offset came out 12h52m wrong and one sync filed 23 trades 46,320 s late.
#
# Real offsets are whole quarter hours within +/-14h, and for one broker they only
# ever change by exactly an hour (DST). A reading that breaks either rule is
# rejected in favour of the last trusted value for that server, kept on disk because
# the sync is a fresh process every minute. With nothing trusted yet, the caller is
# told None and must not import -- skipping one run is cheap, a shifted day is not.
# --- Offsets in the PAST ------------------------------------------------------------
# The terminal reports one offset: today's. A broker that keeps daylight saving time
# was an hour further ahead before its last switch, so converting October's deals
# with November's offset files every one of them an hour late. A re-import of 40 days
# made after the 1 Nov switch showed exactly that: the same positions, imported back
# in October with the October offset, sat 3600 s earlier than the re-import.
#
# MT5 cannot say what its offset WAS, so the rule is configured in `[mt5] broker_dst`:
#   eu    DST from the last Sunday of March to the last Sunday of October, 01:00 UTC.
#         HFMarkets: the offset it reported live was already +2h on 29 Oct, and
#         every position it imported in October matches this rule to the second.
#   us    DST from the second Sunday of March, 07:00 UTC, to the first Sunday of
#         November, 06:00 UTC (servers aligned to New York).
#   none  (default) a single offset, exactly as before.
BROKER_DST = "none"


def _nth_sunday(year, month, n):
    d = dt.date(year, month, 1)
    first = d + dt.timedelta(days=(6 - d.weekday()) % 7)
    return first + dt.timedelta(weeks=n - 1)


def _last_sunday(year, month):
    d = (dt.date(year, month + 1, 1) if month < 12 else dt.date(year + 1, 1, 1)) - dt.timedelta(days=1)
    return d - dt.timedelta(days=(d.weekday() + 1) % 7)


def eu_dst_active(utc_ts):
    """Is EU summer time in force at this UTC instant?"""
    t = dt.datetime.fromtimestamp(utc_ts, dt.timezone.utc)
    start = dt.datetime.combine(_last_sunday(t.year, 3), dt.time(1), dt.timezone.utc)
    end = dt.datetime.combine(_last_sunday(t.year, 10), dt.time(1), dt.timezone.utc)
    return start <= t < end


def dst_active(utc_ts):
    if BROKER_DST == "us":
        return us_dst_active(utc_ts)
    if BROKER_DST == "eu":
        return eu_dst_active(utc_ts)
    return False


def us_dst_active(utc_ts):
    """Is US daylight saving time in force at this UTC instant?"""
    t = dt.datetime.fromtimestamp(utc_ts, dt.timezone.utc)
    start = dt.datetime.combine(_nth_sunday(t.year, 3, 2), dt.time(7), dt.timezone.utc)
    end = dt.datetime.combine(_nth_sunday(t.year, 11, 1), dt.time(6), dt.timezone.utc)
    return start <= t < end


def offset_at(broker_ts, current_offset, now=None):
    """The broker's offset at the moment of a past broker-clock timestamp.

    `current_offset` is today's (already trusted). With a broker_dst rule it is split
    into the standard offset and today's DST hour, and the hour is re-applied
    according to whether DST was in force then. The UTC instant used to decide is
    computed with the standard offset; that is an hour out only within the hour of
    the switch itself, which is a Sunday with the market shut."""
    if current_offset is None or BROKER_DST not in ("us", "eu"):
        return current_offset
    now = time.time() if now is None else now
    standard = current_offset - (3600 if dst_active(now) else 0)
    return standard + (3600 if dst_active(int(broker_ts) - standard) else 0)


OFFSET_CACHE_PATH = os.path.join(HERE, ".broker-offset.json")
MAX_ABS_OFFSET = 14 * 3600
# How long to wait for a NEW tick before concluding the market is closed. Gold and FX
# tick several times a second while open, so a few seconds is ample; it is only spent
# when a reading differs from the trusted value, never on the normal every-minute run.
LIVE_PROBE_SECONDS = 4
_offset_rejections = set()


def _read_offset_cache():
    try:
        with open(OFFSET_CACHE_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_offset_cache(cache):
    try:
        with open(OFFSET_CACHE_PATH, "w", encoding="utf-8") as f:
            json.dump(cache, f, indent=2, sort_keys=True)
    except OSError as e:
        log(f"Could not save the trusted broker offset ({e}); it will be re-checked next run.")


def plausible_offset(seconds):
    """A whole quarter hour within +/-14h -- the shape every real UTC offset has."""
    return (isinstance(seconds, int) and not isinstance(seconds, bool)
            and seconds % 900 == 0 and abs(seconds) <= MAX_ABS_OFFSET)


def trusted_offset(server, measured, source):
    """The offset to use for this broker server, or None if none can be trusted.

    Accepts `measured` when it is plausible and either nothing is known yet or it
    equals / differs by exactly one hour (a DST switch) from the last trusted value.
    Anything else falls back to that last trusted value."""
    key = server or "default"
    cache = _read_offset_cache()
    last = cache.get(key)
    if plausible_offset(measured) and (last is None or measured == last or abs(measured - last) == 3600):
        if measured != last:
            if last is not None:
                log(f"Broker clock offset for {key} changed {last:+d}s -> {measured:+d}s "
                    "(a DST switch); using the new value.")
            cache[key] = measured
            _write_offset_cache(cache)
        return measured
    # Log each distinct rejection once per process; this runs on every read.
    if (key, measured) not in _offset_rejections:
        _offset_rejections.add((key, measured))
        fallback = f"keeping the last trusted {last:+d}s" if last is not None else \
            "no earlier trusted value, so nothing is imported until a good reading arrives"
        log(f"Ignoring broker clock offset {measured!r}s from {source} for {key}: not a "
            f"plausible offset, an impossible jump, or quotes were not flowing. Usually "
            f"the terminal has just started and has not received a tick yet, or the "
            f"market is closed. {fallback}.")
    return last


class NativeBackend:
    name = "MetaTrader5 package"

    def initialize(self, **kwargs):
        return mt5.initialize(**kwargs)

    def last_error(self):
        return mt5.last_error()

    def account_info(self):
        return mt5.account_info()

    def broker_offset(self):
        """Seconds the broker clock runs ahead of UTC.

        The Python package exposes no equivalent of MQL5's TimeGMT(), so it is read
        off a live tick: tick.time is broker time for an event happening right now,
        so its distance from this machine's clock IS the offset. Rounded to the
        quarter hour, since real offsets are whole or half hours and this comparison
        carries a little latency. Cached -- it only changes at a broker DST switch.
        """
        if getattr(self, "_offset", None) is not None:
            return self._offset
        measured = None
        server = getattr(mt5.account_info(), "server", "")
        try:
            newest = self._freshest_tick_time()
            if newest:
                measured = int(round((newest - time.time()) / 900.0) * 900)
                # "Distance from this machine's clock" only IS the offset while the
                # tick is from right now. With the market shut (weekend, the daily
                # break) the newest tick is hours old and the reading is that age,
                # not the offset -- and it still looks like one: on a Saturday it came
                # out -49,500 (-13h45m), a whole quarter hour inside +/-14h, was
                # trusted because nothing was on file yet, and every later reading was
                # then refused as an impossible jump from it. An hour of staleness (the
                # daily break) is indistinguishable from a DST switch the same way.
                # So a reading that DIFFERS from the trusted value must first prove the
                # quotes are live; one that matches it needs no proof.
                if measured != _read_offset_cache().get(server or "default") \
                        and not self._quotes_flowing(newest):
                    measured = None
        except Exception as e:  # noqa: BLE001 - never let clock detection kill a sync
            log(f"Could not measure the broker clock offset ({e}).")
        offset = trusted_offset(server, measured, "the freshest tick")
        if offset is not None:
            self._offset = offset       # cached only once it is trusted
        return offset

    def _freshest_tick_time(self):
        """Broker-clock time of the newest tick across the watched symbols, or 0.

        The FRESHEST tick, not the first symbol that has one: the old loop took
        whichever of the first 20 symbols answered, and a symbol that has not
        traded for hours hands back a stale time that still rounds to a
        perfectly ordinary-looking quarter hour."""
        symbols = [s for s in (mt5.symbols_get() or []) if getattr(s, "select", False)] \
            or (mt5.symbols_get() or [])
        newest = 0
        for sym in symbols:
            tick = mt5.symbol_info_tick(sym.name)
            if tick and tick.time and tick.time > newest:
                newest = tick.time
        return newest

    def _quotes_flowing(self, since):
        """Does a tick newer than `since` arrive within LIVE_PROBE_SECONDS?"""
        deadline = time.time() + LIVE_PROBE_SECONDS
        while time.time() < deadline:
            time.sleep(0.5)
            if self._freshest_tick_time() > since:
                return True
        return False

    def history_deals_get(self, frm, to):
        """Deals in the window, with their times converted to true UTC.

        The window arguments stay in broker time on purpose: that is what the
        terminal filters on. Only the times coming back are corrected, so that
        everything downstream of this backend is UTC."""
        offset = self.broker_offset()
        if offset is None:
            return None
        out = []
        for d in (mt5.history_deals_get(frm, to) or []):
            fields = {k: getattr(d, k) for k in dir(d)
                      if not k.startswith("_") and not callable(getattr(d, k))}
            fields["time"] = broker_time_to_utc(d.time, offset_at(d.time, offset))
            out.append(_Obj(fields))
        return out

    def positions_get(self):
        return mt5.positions_get()

    def execute_order(self, o, check_only=False):
        """Run one request queued in TradeNote: open (market / limit / stop), modify
        (SL/TP, or a pending order's price), cancel a pending order, or close one
        position / all the positions the page listed (close, closeAll). Returns the
        dict the server's /api/orders/<id>/result expects. check_only runs MT5's
        own order_check and never sends -- a dry run against the real terminal."""
        ai = mt5.account_info()
        if ai is None or f"{ai.login}@{ai.server}" != o.get("account"):
            return {"ok": False, "message": f"Terminal is logged into {getattr(ai, 'login', '?')}, not {o.get('account')}."}
        if o.get("action") == "closeAll":
            # The positions the page showed; each one closed on its own.
            results = [self.execute_order({**o, "action": "close", "ticket": t}, check_only)
                       for t in (o.get("tickets") or [])]
            done = sum(1 for r in results if r.get("ok"))
            fails = [r["message"] for r in results if not r.get("ok")]
            return {"ok": done > 0 and not fails, "message": f"Closed {done}/{len(results)}."
                    + (" " + " | ".join(fails[:3]) if fails else "")}
        if o.get("action") == "close":
            pos = mt5.positions_get(ticket=int(o["ticket"]))
            if not pos:
                return {"ok": False, "message": f"Position {o['ticket']} is already closed."}
            o = {**o, "symbol": pos[0].symbol, "side": "buy" if pos[0].type == 0 else "sell",
                 "volume": pos[0].volume}
        sym = o["symbol"]
        info = mt5.symbol_info(sym)
        if info is None or not mt5.symbol_select(sym, True):
            return {"ok": False, "message": f"Unknown symbol {sym}."}
        px = lambda v: round(float(v or 0), info.digits)
        action = o.get("action", "open")
        buy = o.get("side") == "buy"
        # filling_mode is a bitmask of what the symbol allows: 1 = FOK, 2 = IOC.
        fillings = [m for bit, m in ((1, mt5.ORDER_FILLING_FOK), (2, mt5.ORDER_FILLING_IOC))
                    if info.filling_mode & bit] + [mt5.ORDER_FILLING_RETURN]

        if action == "close":
            tick = mt5.symbol_info_tick(sym)
            if tick is None:
                return {"ok": False, "message": f"No price for {sym}."}
            # The opposite deal against this position closes it whole.
            req = {"action": mt5.TRADE_ACTION_DEAL, "position": int(o["ticket"]), "symbol": sym,
                   "volume": o["volume"], "type": mt5.ORDER_TYPE_SELL if buy else mt5.ORDER_TYPE_BUY,
                   "price": tick.bid if buy else tick.ask, "deviation": 50, "magic": 20261121,
                   "comment": "TN close", "type_time": mt5.ORDER_TIME_GTC}
            what = f"Closed {o['volume']} {sym} #{o['ticket']}."
        elif action == "cancel":
            req = {"action": mt5.TRADE_ACTION_REMOVE, "order": int(o["ticket"])}
            what = f"Cancelled order {o['ticket']}."
        elif action == "modify" and o.get("target") == "pending":
            req = {"action": mt5.TRADE_ACTION_MODIFY, "order": int(o["ticket"]), "symbol": sym,
                   "price": px(o["price"]), "sl": px(o["sl"]), "tp": px(o.get("tp")),
                   "type_time": mt5.ORDER_TIME_GTC}
            what = f"Order {o['ticket']} now at {req['price']}, SL {req['sl']}, TP {req['tp'] or '-'}."
        elif action == "modify":
            req = {"action": mt5.TRADE_ACTION_SLTP, "position": int(o["ticket"]), "symbol": sym,
                   "sl": px(o["sl"]), "tp": px(o.get("tp"))}
            what = f"Position {o['ticket']}: SL {req['sl']}, TP {req['tp'] or '-'}."
        else:
            step = info.volume_step or 0.01
            volume = round(round(float(o["lot"]) / step) * step, 2)
            if not (info.volume_min <= volume <= info.volume_max):
                return {"ok": False, "message": f"Lot {volume} outside {info.volume_min}-{info.volume_max}."}
            kind = o.get("type", "market")
            req = {"symbol": sym, "volume": volume, "sl": px(o["sl"]), "tp": px(o.get("tp")),
                   "deviation": 50, "magic": 20261121, "comment": "TN " + str(o["id"])[:10],
                   "type_time": mt5.ORDER_TIME_GTC}
            if kind == "market":
                tick = mt5.symbol_info_tick(sym)
                if tick is None:
                    return {"ok": False, "message": f"No price for {sym}."}
                req.update(action=mt5.TRADE_ACTION_DEAL, price=tick.ask if buy else tick.bid,
                           type=mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL)
                what = f"{o['side']} {volume} {sym} at market."
            else:
                req.update(action=mt5.TRADE_ACTION_PENDING, price=px(o["price"]), type={
                    ("buy", "limit"): mt5.ORDER_TYPE_BUY_LIMIT, ("buy", "stop"): mt5.ORDER_TYPE_BUY_STOP,
                    ("sell", "limit"): mt5.ORDER_TYPE_SELL_LIMIT, ("sell", "stop"): mt5.ORDER_TYPE_SELL_STOP,
                }[(o["side"], kind)])
                # Brokers differ on which filling a resting order accepts; RETURN is the usual one.
                fillings = [mt5.ORDER_FILLING_RETURN] + fillings[:-1]
                what = f"Placed {o['side']} {kind} {volume} {sym} at {req['price']}."

        if action != "cancel":
            # Take the first filling mode the terminal accepts (only openings use it).
            chk = None
            for f in (fillings if action in ("open", "close") else [None]):
                if f is not None:
                    req["type_filling"] = f
                chk = mt5.order_check(req)
                if chk is not None and chk.retcode == 0:
                    break
            if chk is None or chk.retcode != 0:
                return {"ok": False, "retcode": getattr(chk, "retcode", 0),
                        "message": f"Rejected by order_check: {getattr(chk, 'comment', mt5.last_error())}"}
        elif not mt5.orders_get(ticket=int(o["ticket"])):
            return {"ok": False, "message": f"Order {o['ticket']} is no longer pending."}
        if check_only:
            return {"ok": False, "retcode": 0, "message": f"Dry run: passed the check, not sent ({what})"}
        r = mt5.order_send(req)
        if r is None or r.retcode not in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED):
            return {"ok": False, "retcode": getattr(r, "retcode", 0),
                    "message": f"Rejected: {getattr(r, 'comment', mt5.last_error())}"}
        out = {"ok": True, "retcode": r.retcode, "message": what}
        if action == "close":
            out["message"] = f"{what[:-1]} at {r.price}."
        if action == "open":
            # A fill's position id comes from its deal; a pending order's future
            # position takes the order ticket, which is also the fallback here.
            deals = mt5.history_deals_get(ticket=r.deal) if r.deal else None
            out.update(price=r.price or req["price"], positionId=deals[0].position_id if deals else r.order)
            if o.get("type", "market") == "market":
                out["message"] = f"Filled {volume} {sym} at {out['price']}."
        return out

    # Installed into the terminal by the live agent: (file, MQL5 folder).
    MQL5_TOOLS = (("TradeNoteBreakEven", "Indicators"), ("TradeNoteSetBreakEven", "Scripts"))
    MQL5_RETIRED = ("TradeNoteStats", "TradeNoteBreakEvenButton",
                    "TradeNoteBreakEvenHelper", "TradeNoteBasket")   # merged into / dropped beside TradeNoteBreakEven

    def install_ea(self):
        """Copy mt5-sync/mql5's tools into the terminal's MQL5/<folder>/TradeNote and
        compile them with the terminal's own MetaEditor, so `git pull` + an agent
        restart is the whole update. A tool already identical and compiled is
        skipped. Returns a status line for the log."""
        ti = mt5.terminal_info()
        if ti is None:
            return None
        here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mql5")
        mql5 = os.path.join(ti.data_path, "MQL5")
        # Retired copies: two of them on one chart drew the same labels at different
        # heights and the panel flickered, so they are removed.
        for folder in ("Experts", "Indicators", "Scripts"):
            for name in self.MQL5_RETIRED:
                for ext in (".mq5", ".ex5", ".log", ".mqh"):
                    old = os.path.join(mql5, folder, "TradeNote", name + ext)
                    if os.path.exists(old):
                        os.remove(old)
        editor = os.path.join(ti.path, "metaeditor64.exe")
        status = []
        for name, folder in self.MQL5_TOOLS:
            dst_dir = os.path.join(mql5, folder, "TradeNote")
            os.makedirs(dst_dir, exist_ok=True)
            changed = False
            for fname in (name + ".mq5",):
                with open(os.path.join(here, fname), "rb") as f:
                    code = f.read()
                dst = os.path.join(dst_dir, fname)
                if os.path.exists(dst):
                    with open(dst, "rb") as f:
                        if f.read() == code:
                            continue
                with open(dst, "wb") as f:
                    f.write(code)
                changed = True
            src = os.path.join(dst_dir, name + ".mq5")
            ex5 = src[:-4] + ".ex5"
            if not changed and os.path.exists(ex5):
                status.append(f"{name} up to date")
                continue
            if not os.path.exists(editor):
                status.append(f"{name} copied; compile it with F7 (MetaEditor not found)")
                continue
            if os.path.exists(ex5):
                os.remove(ex5)   # so a failed compile cannot pass for the old build
            subprocess.run([editor, f"/compile:{src}", f"/log:{src[:-4]}.log"], timeout=120,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            status.append(f"{name} installed ({folder}/TradeNote)" if os.path.exists(ex5)
                          else f"{name} did not compile; see {src[:-4]}.log")
        return "MQL5 tools: " + "; ".join(status)

    def refresh(self):
        """No-op: every read queries the terminal directly, so the data is never
        stale. Exists so a live loop can call refresh() without asking which
        backend it holds (BridgeBackend has real work to do here)."""
        return True

    def live_snapshot(self):
        """Open positions + equity, in the shape POST /api/live expects.

        Lives on the backend rather than in mt5_live.py because it is exactly the
        part that differs per platform: here the terminal is queried directly, in
        BridgeBackend the same numbers are read back out of the EA's file."""
        ai = mt5.account_info()
        if ai is None:
            return None

        offset = self.broker_offset()
        if offset is None:
            return None
        positions = []
        symbols = set()
        for p in (mt5.positions_get() or []):
            symbols.add(p.symbol)
            positions.append({
                "ticket": p.ticket,
                "symbol": p.symbol,
                # MT5 encodes direction as 0=buy, 1=sell.
                "side": "buy" if p.type == DEAL_TYPE_BUY else "sell",
                "volume": p.volume,
                "priceOpen": p.price_open,
                "priceCurrent": p.price_current,
                "sl": p.sl,
                "tp": p.tp,
                "profit": p.profit,
                "swap": p.swap,
                "openTime": broker_time_to_utc(p.time, offset),
            })

        # Orders placed but not filled. They carry the same decisions a position
        # does -- entry, size, stop, target -- and are the part of the plan that is
        # still ahead, so they belong in the same snapshot rather than being
        # invisible until they trigger. Ticks are collected for their symbols too,
        # or a pending order on a symbol with no open position would have no price
        # to measure its distance against.
        # Stops for every position touched today, open or already closed, keyed by
        # ticket. The entry checklist needs an order's SL/TP even when it asks
        # about it after the position is gone, and by then there is nowhere else
        # to read them from: MT5's history keeps only the stops that were attached
        # to the ORDER, so anything set on the position after entry (the usual
        # case) is lost the moment it closes. Carrying them on the live snapshot
        # is what makes the closed case answerable at all.
        stops = {}
        for p in positions:
            if p["sl"] or p["tp"]:
                stops[str(p["ticket"])] = {"sl": p["sl"], "tp": p["tp"]}
        for ticket, sl_tp in self.closed_stops_today(offset).items():
            stops.setdefault(ticket, sl_tp)

        pending = []
        for o in (mt5.orders_get() or []):
            kind = PENDING_ORDER_TYPES.get(o.type)
            if not kind:
                continue          # a market order mid-execution, not a resting one
            side, label = kind
            symbols.add(o.symbol)
            pending.append({
                "ticket": o.ticket,
                "symbol": o.symbol,
                "side": side,
                "kind": label,
                # volume_current, not volume_initial: a partially filled order has
                # only this much left waiting.
                "volume": o.volume_current,
                "priceOpen": o.price_open,
                "priceCurrent": o.price_current,
                "sl": o.sl,
                "tp": o.tp,
                "setupTime": broker_time_to_utc(o.time_setup, offset),
            })

        # Every Market Watch symbol too, so the order form in TradeNote has a live
        # price (and its symbol list) even with nothing open.
        symbols |= {s.name for s in (mt5.symbols_get() or []) if getattr(s, "select", False)}
        ticks = {}
        for sym in symbols:
            t = mt5.symbol_info_tick(sym)
            if t:
                ticks[sym] = {"bid": t.bid, "ask": t.ask}

        return {
            "login": ai.login,
            "server": ai.server,     # with login, the account the server checks (allowedSyncAccounts)
            "currency": ai.currency,
            # balance excludes open trades; equity includes their floating P&L.
            # Both are sent so the UI can show "banked vs on the table".
            "balance": ai.balance,
            "equity": ai.equity,
            "profit": ai.profit,
            "margin": ai.margin,
            "marginFree": ai.margin_free,
            "positions": positions,
            "pending": pending,
            "stops": stops,
            "ticks": ticks,
            "t": int(time.time()),
        }

    def closed_stops_today(self, offset):
        """{ticket: {sl, tp}} for positions closed today that carried stops.

        Only orders keep SL/TP in MT5's history, and only the values they were
        placed with -- so this recovers a pending order's stops but not one added
        to a running position. Whatever it cannot recover was already captured
        live while the position was open (see the caller).

        Re-read on a timer rather than every snapshot: this loop runs once a
        second and the answer changes at most when a position closes.
        """
        now = time.time()
        if getattr(self, "_stops_at", 0) + 30 > now:
            return self._stops_cache
        self._stops_at = now
        self._stops_cache = {}
        try:
            # Broker-clock bounds, since that is the clock history is filed under.
            day_start = dt.datetime.fromtimestamp(now + offset).replace(
                hour=0, minute=0, second=0, microsecond=0)
            for o in (mt5.history_orders_get(
                    day_start, dt.datetime.fromtimestamp(now + offset) + dt.timedelta(minutes=1)) or []):
                if o.position_id and (o.sl or o.tp):
                    self._stops_cache[str(o.position_id)] = {"sl": o.sl, "tp": o.tp}
        except Exception:  # noqa: BLE001 -- history is a nicety, never fatal
            pass
        return self._stops_cache

    def balance_deals(self):
        """Every deposit/withdrawal the account has ever had. The native package
        can query the real history, so this is simply an unbounded window."""
        frm = dt.datetime(2000, 1, 1)
        to = dt.datetime.now() + dt.timedelta(days=2)
        deals = self.history_deals_get(frm, to)   # already UTC-corrected
        return [d for d in deals if d.type == DEAL_TYPE_BALANCE and d.profit != 0]

    def shutdown(self):
        mt5.shutdown()

    # Why the last terminal_running() said no, for the live agent to report to the
    # app. The reason used to exist only as a log line on this machine, so the
    # browser could not tell "no agent" from "agent fine, terminal silent" and told
    # the user to start an agent that was already running.
    last_reason = None

    def terminal_running(self):
        running = mt5_terminal_running()
        self.last_reason = None if running else "MetaTrader 5 is not running."
        return running


class BridgeBackend:
    # See NativeBackend.last_reason.
    last_reason = None

    """Reads the EA's JSON export. Everything is served from the one file, so it
    is loaded once per run and then answered from memory."""

    name = "TradeNoteExport EA bridge file"

    def __init__(self, path=""):
        self._path = path
        self._data = None

    # -- discovery ---------------------------------------------------------
    @staticmethod
    def discover():
        """Find the EA's output file.

        Covers the layouts MT5 actually uses:
          - normal install: %APPDATA%/MetaQuotes/Terminal/<hash>/MQL5/Files
          - portable install (portable.txt): the data folder moves into the
            program folder, so MQL5/Files sits beside terminal64.exe and nothing
            lands under APPDATA at all
          - macOS: either of those, nested inside MT5's Wine bottle
          - the shared Terminal/Common/Files, if the EA is set to use it

        Newest mtime wins, so a live terminal beats a stale leftover copy."""
        import glob

        home = os.path.expanduser("~")
        patterns = []

        roots = []
        appdata = os.environ.get("APPDATA")
        if appdata:
            roots.append(appdata)
        roots += [
            os.path.join(home, "Library", "Application Support", "*", "drive_c",
                         "users", "*", "AppData", "Roaming"),
            os.path.join(home, ".wine", "drive_c", "users", "*", "AppData", "Roaming"),
        ]
        for root in roots:
            for tail in (("Terminal", "Common", "Files"), ("Terminal", "*", "MQL5", "Files")):
                patterns.append(os.path.join(root, "MetaQuotes", *tail, BRIDGE_FILENAME))

        # Portable installs: MQL5/Files lives under the program folder.
        for progs in (r"C:\Program Files", r"C:\Program Files (x86)",
                      os.path.join(home, "Library", "Application Support", "*",
                                   "drive_c", "Program Files"),
                      os.path.join(home, "Library", "Application Support", "*",
                                   "drive_c", "Program Files (x86)"),
                      os.path.join(home, ".wine", "drive_c", "Program Files")):
            patterns.append(os.path.join(progs, "*", "MQL5", "Files", BRIDGE_FILENAME))

        matches = []
        for pattern in patterns:
            matches.extend(glob.glob(pattern))
        return max(matches, key=os.path.getmtime) if matches else ""

    # -- MetaTrader5-shaped API -------------------------------------------
    def initialize(self, **kwargs):
        if not self._path:
            self._path = self.discover()
        if not self._path or not os.path.exists(self._path):
            return False
        try:
            with open(self._path, encoding="utf-8") as f:
                self._data = json.load(f)
        except (OSError, ValueError) as e:
            self._err = f"cannot read {self._path}: {e}"
            return False
        return True

    def last_error(self):
        return getattr(self, "_err", f"bridge file not found (looked for {BRIDGE_FILENAME})")

    def broker_offset(self):
        """Seconds the broker clock runs ahead of UTC.

        From the EA when it is new enough to export it. Otherwise inferred from how
        far the file's own `exported_at` (a broker clock reading) sits ahead of this
        machine's clock, rounded to the nearest quarter hour -- every real broker
        offset is a whole or half hour, so rounding turns the second or two of write
        latency into an exact answer. Inference is a fallback, not the design: it
        assumes the host clock is right, which is why the EA reports it directly."""
        data = self._data or {}
        server = ((data.get("account") or {}).get("server")) or ""
        if data.get("gmt_offset") is not None:
            try:
                measured = int(data["gmt_offset"])
            except (TypeError, ValueError):
                measured = None
            offset = trusted_offset(server, measured, "the EA's gmt_offset")
        else:
            exported = data.get("exported_at")
            guessed = int(round((float(exported) - time.time()) / 900.0) * 900) if exported else None
            if guessed is not None and not getattr(self, "_warned_offset", False):
                log(f"Bridge file has no 'gmt_offset' -- inferring the broker clock is "
                    f"UTC{guessed / 3600:+.2f}h from the file's own timestamp. Recompile "
                    f"TradeNoteExport.mq5 (F7) and re-attach it to have the terminal "
                    f"report this exactly.")
                self._warned_offset = True
            offset = trusted_offset(server, guessed, "the file's exported_at")
        if offset is None:
            self._err = ("the terminal's clock offset is not trustworthy yet (it has "
                         "probably just started); waiting for a good reading")
            self.last_reason = ("MetaTrader 5 reported an implausible clock offset, usually "
                                "right after it starts; trades are held back until it settles.")
        return offset

    def account_info(self):
        a = (self._data or {}).get("account") or {}
        return _Obj({
            "login": a.get("login", 0),
            "server": a.get("server", ""),
            "currency": a.get("currency", "USD"),
            "balance": float(a.get("balance", 0) or 0),
            "equity": float(a.get("equity", 0) or 0),
        })

    def history_deals_get(self, frm, to):
        """Same signature as the native call. The EA exports its own window, so
        this filters that down to the caller's range using the same broker-time
        stamps the native package returns."""
        frm_unix = frm.timestamp() if isinstance(frm, dt.datetime) else float(frm)
        to_unix = to.timestamp() if isinstance(to, dt.datetime) else float(to)
        out = []
        offset = self.broker_offset()
        if offset is None:
            return None
        for d in (self._data or {}).get("deals", []):
            # Broker clock -> UTC before anything compares or stores it, with the
            # offset that applied THEN (see offset_at), not today's.
            t = float(broker_time_to_utc(d.get("time", 0), offset_at(d.get("time", 0), offset)))
            if frm_unix <= t <= to_unix:
                out.append(_Obj({
                    "ticket": d.get("ticket", 0),
                    "time": int(t),
                    "type": int(d.get("type", -1)),
                    "entry": int(d.get("entry", -1)),
                    "symbol": d.get("symbol", ""),
                    "volume": float(d.get("volume", 0) or 0),
                    "price": float(d.get("price", 0) or 0),
                    "position_id": d.get("position_id", 0),
                    "commission": float(d.get("commission", 0) or 0),
                    "fee": float(d.get("fee", 0) or 0),
                    "swap": float(d.get("swap", 0) or 0),
                    "profit": float(d.get("profit", 0) or 0),
                    "comment": d.get("comment", ""),
                }))
        return out

    def positions_get(self):
        return [_Obj({"ticket": t, "identifier": t})
                for t in (self._data or {}).get("open_positions", [])]

    def refresh(self):
        """Re-read the file. initialize() loaded one snapshot into memory, which
        the EA has already overwritten by the next tick -- so for a live loop this
        re-read IS how new data arrives."""
        return self.initialize()

    def live_snapshot(self):
        """Same shape as NativeBackend.live_snapshot, rebuilt from the EA's file.

        Freshness is whatever the EA's ExportIntervalSeconds is, so this cannot be
        more current than the file -- polling faster only re-reads the same bytes.
        Returns None when the EA predates the `positions` key, so the caller says
        "recompile the EA" instead of streaming an account that looks flat."""
        data = self._data or {}
        detail = data.get("positions")
        if detail is None:
            return None
        a = data.get("account") or {}
        offset = self.broker_offset()
        if offset is None:
            return None

        positions = []
        ticks = {}
        for p in detail:
            sym = p.get("symbol", "")
            positions.append({
                "ticket": p.get("ticket", 0),
                "symbol": sym,
                "side": "buy" if int(p.get("type", 0)) == DEAL_TYPE_BUY else "sell",
                "volume": float(p.get("volume", 0) or 0),
                "priceOpen": float(p.get("price_open", 0) or 0),
                "priceCurrent": float(p.get("price_current", 0) or 0),
                "sl": float(p.get("sl", 0) or 0),
                "tp": float(p.get("tp", 0) or 0),
                "profit": float(p.get("profit", 0) or 0),
                "swap": float(p.get("swap", 0) or 0),
                "openTime": int(broker_time_to_utc(p.get("time", 0) or 0, offset_at(p.get("time", 0) or 0, offset))),
            })
            if sym and "bid" in p and "ask" in p:
                ticks[sym] = {"bid": float(p["bid"]), "ask": float(p["ask"])}

        # Pending orders are exported only by an EA new enough to write them.
        # Absent key means "this EA does not report them", which is not the same
        # as "there are none" -- but an empty list is the honest render either
        # way, and it keeps the snapshot one shape across both backends.
        pending = []
        for o in (data.get("orders") or []):
            kind = PENDING_ORDER_TYPES.get(int(o.get("type", -1)))
            if not kind:
                continue
            side, label = kind
            pending.append({
                "ticket": o.get("ticket", 0),
                "symbol": o.get("symbol", ""),
                "side": side,
                "kind": label,
                "volume": float(o.get("volume_current", o.get("volume", 0)) or 0),
                "priceOpen": float(o.get("price_open", 0) or 0),
                "priceCurrent": float(o.get("price_current", 0) or 0),
                "sl": float(o.get("sl", 0) or 0),
                "tp": float(o.get("tp", 0) or 0),
                "setupTime": int(broker_time_to_utc(o.get("time_setup", 0) or 0, offset)),
            })

        return {
            "login": a.get("login", 0),
            "server": a.get("server", ""),
            "currency": a.get("currency", "USD"),
            "balance": float(a.get("balance", 0) or 0),
            "equity": float(a.get("equity", 0) or 0),
            "profit": float(a.get("profit", 0) or 0),
            "margin": float(a.get("margin", 0) or 0),
            "marginFree": float(a.get("margin_free", 0) or 0),
            "positions": positions,
            "pending": pending,
            # Open positions only: the EA exports no order history to recover
            # stops from once a position has closed.
            "stops": {str(p["ticket"]): {"sl": p["sl"], "tp": p["tp"]}
                      for p in positions if p["sl"] or p["tp"]},
            "ticks": ticks,
            # The EA's own write time, not now(): this snapshot describes the
            # terminal as of then, and the UI should not age it from the read.
            # Converted too, or a broker ahead of UTC makes every snapshot look
            # like it came from the future and never stale.
            "t": int(broker_time_to_utc(data.get("exported_at"), offset)
                     if data.get("exported_at") else time.time()),
        }

    def balance_deals(self):
        """Deposits/withdrawals over the account's whole life.

        The EA exports these separately from `deals` precisely because `deals` is
        windowed to LookbackDays: filtering that window would report only the most
        recent top-up as the lifetime total. An EA built before `balance_ops`
        existed won't have the key -- fall back to the window and say so, rather
        than silently under-reporting."""
        data = self._data or {}
        ops = data.get("balance_ops")
        if ops is None:
            log("Bridge file has no 'balance_ops' -- deposit/withdrawal totals cover "
                "only the EA's LookbackDays window. Recompile TradeNoteExport.mq5 (F7) "
                "and re-attach it to pick up the full history.")
            return [d for d in self.history_deals_get(dt.datetime(2000, 1, 1),
                                                      dt.datetime.now() + dt.timedelta(days=2))
                    if d.type == DEAL_TYPE_BALANCE and d.profit != 0]
        offset = self.broker_offset()
        if offset is None:
            return []
        return [_Obj({
            "time": int(broker_time_to_utc(o.get("time", 0), offset_at(o.get("time", 0), offset))),
            "type": DEAL_TYPE_BALANCE,
            "profit": float(o.get("profit", 0) or 0),
            "comment": o.get("comment", ""),
        }) for o in ops if float(o.get("profit", 0) or 0) != 0]

    def shutdown(self):
        self._data = None

    def terminal_running(self):
        """The file's freshness IS the liveness signal: the EA rewrites it on a
        timer, so a stale file means the terminal (or the EA) is not running. A
        closed terminal must not look like an empty account, or the sync would
        push a snapshot showing zero balance."""
        if not self._path:
            self._path = self.discover()
        if not self._path or not os.path.exists(self._path):
            self.last_reason = ("No bridge file found -- the TradeNoteExport EA has "
                                "not run in this terminal yet.")
            return False
        age = time.time() - os.path.getmtime(self._path)
        if age > BRIDGE_STALE_SECONDS:
            log(f"Bridge file is {int(age)}s old (limit {BRIDGE_STALE_SECONDS}s) "
                "-- MT5 or the TradeNoteExport EA is not running.")
            # Both causes are named because this side cannot tell them apart: the
            # file going stale looks identical whether the terminal closed or the
            # EA came off its chart.
            self.last_reason = (
                f"The MT5 bridge file has not been updated for {int(age)}s. "
                "Either MetaTrader 5 is closed, or the TradeNoteExport EA is not "
                "attached to a chart with Algo Trading on.")
            return False
        self.last_reason = None
        return True


def load_config():
    if not os.path.exists(CONFIG_PATH):
        sys.exit(f"Missing {CONFIG_PATH}. Copy config.example.ini -> config.ini and fill it in.")
    cfg = configparser.ConfigParser()
    cfg.read(CONFIG_PATH, encoding="utf-8")
    return cfg


def load_state():
    if not os.path.exists(STATE_PATH):
        return {}
    with open(STATE_PATH, encoding="utf-8") as f:
        state = json.load(f)

    # One-time migration. The watermark used to hold a BROKER-clock timestamp;
    # deal times are now true UTC, which on a broker ahead of UTC makes every new
    # deal look older than the watermark -- so the sync would report "nothing new"
    # for exactly the broker's offset after every trade, silently. Dropping the
    # watermark once costs a single re-send of the sliding window, and TradeNote
    # dedups imports, so it is the cheap side of the trade.
    if not state.get("times_are_utc"):
        if state.pop("last_deal_unix", None) is not None:
            log("State watermark was in broker time; clearing it once so the "
                "UTC-corrected deals are not mistaken for old ones.")
        state["times_are_utc"] = True
        save_state(state)

    # Per-account state, replacing the single watermark + signature this file used
    # to hold for the whole account. One shared watermark is wrong the moment the
    # terminal is logged into a second account: the two accounts' deals interleave
    # in time, so account A's newest deal sits BEHIND the watermark account B just
    # advanced -- and every later run on A reports "nothing new to sync" while A's
    # trades never arrive. One bucket per login (see account_state) fixes it;
    # dropping the shared values costs a single re-send of the sliding window,
    # which TradeNote dedups.
    #
    # Unconditional rather than gated on a first sighting: this job runs every
    # minute, so an upgrade lands mid-flight and a run of the old code can write a
    # legacy key back AFTER the migration -- where a one-shot migration would then
    # leave it forever, ignored and misleading. Cleaning whenever one is seen is
    # idempotent and self-healing.
    legacy_watermark = state.pop("last_deal_unix", None)
    legacy_sig = state.pop("last_account_sig", None)
    if "accounts" not in state:
        state["accounts"] = {}
        if legacy_watermark is not None:
            log("State was shared across accounts; moving to per-account "
                "watermarks (one re-send of the window, then steady again).")
    if legacy_watermark is not None or legacy_sig is not None:
        save_state(state)
    return state


def account_state(state, login):
    """This login's own bucket of state, created on first sight.

    Keyed by login rather than by login@server: a server migration (Live8 ->
    Live16) keeps the account number, and the watermark is about the account's
    deals, not about which gateway served them."""
    accounts = state.setdefault("accounts", {})
    return accounts.setdefault(str(login), {})


def save_state(state):
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)


def tradenote_up(cfg):
    """True if the TradeNote project (Docker/dev server) is running and reachable.
    Ties the whole sync to the app's lifecycle: when TradeNote is down we skip the
    run entirely -- before touching MT5 -- so nothing happens (and MT5 is never
    launched) unless the project is actually up."""
    try:
        url = cfg.get("tradenote", "url").rstrip("/")
        # A hosted TradeNote (Render's free tier) sleeps when idle and takes ~30-60 s
        # to wake; a 5 s wait reported it "not reachable" on every run until it woke.
        local = url.startswith(("http://localhost", "http://127.0.0.1"))
        r = requests.get(url, timeout=5 if local else 60)
        return r.status_code < 500
    except Exception:  # noqa: BLE001 - any connection error means it's down
        return False


def account_allowed(cfg, label):
    """(allowed, reason): may this account sync to TradeNote? (GET /api/mt5/allowed)

    The server refuses a push from an account that is not in the user's allowed list
    whatever this says; asking first means a terminal logged into the wrong account
    sends nothing at all and says why, instead of failing request by request.
    Anything short of a clear yes is a no."""
    try:
        r = requests.get(cfg.get("tradenote", "url").rstrip("/") + "/api/mt5/allowed",
                         params={"account": label},
                         headers={"api-key": cfg.get("tradenote", "api_key")}, timeout=30)
        if r.status_code == 401:
            return False, "TradeNote refused the api key ([tradenote] api_key in config.ini)."
        if r.status_code == 404:
            return False, "this TradeNote has no account check (update it, or it is still starting)."
        if r.status_code != 200:
            return False, f"unexpected HTTP {r.status_code} from TradeNote."
        if r.json().get("allowed") is True:
            return True, ""
    except (requests.RequestException, ValueError) as e:
        return False, f"could not ask TradeNote ({e.__class__.__name__})."
    return False, "Add it in TradeNote: Settings -> MT5 accounts allowed to sync."


DEFAULT_MAX_CATCHUP_DAYS = 90


def server_last_trade(cfg, label):
    """(asked_ok, unix): the newest trade TradeNote holds for this account.

    `unix` is None when it holds none yet. `asked_ok` False means the server could
    not say (older server, network) -- the caller then keeps the plain window."""
    try:
        r = requests.get(cfg.get("tradenote", "url").rstrip("/") + "/api/mt5/last-trade",
                         params={"account": label},
                         headers={"api-key": cfg.get("tradenote", "api_key")}, timeout=30)
        if r.status_code == 200:
            return True, r.json().get("lastTradeUnix")
    except (requests.RequestException, ValueError):
        pass
    return False, None


def crosses_dst_switch(frm, now):
    """Does a broker DST switch (EU or US rule) fall between these two moments?

    Deals before a switch carry the OLD offset, but without a `broker_dst` rule the
    sync converts every deal with today's -- an hour out, and a re-import then files
    those trades a second time beside the correct copies."""
    a, b = int(frm.timestamp()), int(now.timestamp())
    return eu_dst_active(a) != eu_dst_active(b) or us_dst_active(a) != us_dst_active(b)


def catchup_from(now, base_days, server_last, max_days):
    """Where the sync window must START so a gap in TradeNote gets refilled.

    The normal window is the last `base_days`. If TradeNote's newest trade for the
    account is older than that -- the machine was off, or this is a new machine --
    start a day before it instead, so everything missed is re-sent. Never further
    back than `max_days` (a payload that size is a deliberate act: --lookback-days).
    An account TradeNote holds nothing for yet starts at that cap. The extra day
    is cover for trades filed by open time and for the timezone seam."""
    frm = now - dt.timedelta(days=base_days)
    cap = now - dt.timedelta(days=max_days)
    want = cap if server_last is None else dt.datetime.fromtimestamp(server_last) - dt.timedelta(days=1)
    return max(min(frm, want), cap) if max_days > base_days else frm


def mt5_terminal_running():
    """True if an MT5 terminal process is already open. Used to avoid mt5.initialize()
    auto-LAUNCHING the terminal on a schedule -- so closing MT5 actually stops the
    sync from popping it back open. If the check itself fails, assume running so a
    detection glitch never silently stops syncing."""
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq terminal64.exe", "/NH"],
            capture_output=True, text=True, timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return "terminal64.exe" in (out.stdout or "").lower()
    except Exception:  # noqa: BLE001
        return True


def pick_backend(cfg):
    """Native where the MetaTrader5 package exists (Windows), bridge file
    everywhere else. `[mt5] backend = native|bridge` in config.ini forces one --
    useful on Windows to test the bridge, or to point at a specific file."""
    global BROKER_DST
    BROKER_DST = (cfg.get("mt5", "broker_dst", fallback="none") or "none").strip().lower()
    choice = cfg.get("mt5", "backend", fallback="auto").strip().lower()
    bridge_file = cfg.get("mt5", "bridge_file", fallback="").strip()

    if choice == "native" or (choice in ("", "auto") and mt5 is not None):
        if mt5 is None:
            sys.exit("backend=native but the MetaTrader5 package is not installed "
                     "(it is Windows-only). Use backend=bridge with the "
                     "TradeNoteExport EA instead -- see mt5-sync/README.md.")
        return NativeBackend()
    return BridgeBackend(bridge_file)


def connect(cfg, backend):
    """Attach to MT5. Native: uses credentials if provided, otherwise the
    already-logged-in terminal session. Bridge: loads the EA's export."""
    login = cfg.get("mt5", "login", fallback="").strip()
    password = cfg.get("mt5", "password", fallback="").strip()
    server = cfg.get("mt5", "server", fallback="").strip()
    path = cfg.get("mt5", "terminal_path", fallback="").strip()

    kwargs = {}
    if isinstance(backend, NativeBackend):
        if path:
            kwargs["path"] = path
        if login and password and server:
            kwargs.update(login=int(login), password=password, server=server)

    ok = backend.initialize(**kwargs)
    if not ok:
        if isinstance(backend, NativeBackend):
            sys.exit(f"mt5.initialize failed: {backend.last_error()} "
                     "(open MT5 and log in, or set login/password/server in config.ini)")
        sys.exit(f"Bridge unavailable: {backend.last_error()}. Attach the "
                 "TradeNoteExport EA to a chart in MT5 (see mt5-sync/README.md), "
                 "or set [mt5] bridge_file in config.ini.")
    info = backend.account_info()
    log(f"Connected via {backend.name}: account {info.login} @ {info.server} ({info.currency})")
    return info


# How far back to look for the other half of a position the window cut through.
LEG_LOOKBACK_DAYS = 30


ARCHIVE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "archive")
DEAL_FIELDS = ("ticket", "position_id", "time", "type", "entry", "symbol", "volume", "price",
               "sl", "tp", "profit", "commission", "swap", "fee", "reason", "comment")


def archive_history(backend, ai, cashflows):
    """Keep a local copy of every deal the terminal has ever shown, per account.

    The broker can close an idle account and its history goes with it, so each run
    merges what the terminal holds now into archive/<login>@<server>.json (deals by
    ticket, cash flows by time+amount). Nothing is ever removed from it. Failures
    only log: the archive must never stop a sync."""
    try:
        login, server = getattr(ai, "login", 0), getattr(ai, "server", "")
        if not login:
            return
        os.makedirs(ARCHIVE_DIR, exist_ok=True)
        path = os.path.join(ARCHIVE_DIR, f"{login}@{server}.json")
        try:
            with open(path, encoding="utf-8") as f:
                arch = json.load(f)
        except (OSError, ValueError):
            arch = {"account": {"login": login, "server": server}, "deals": {}, "cashflows": {}}
        before = (len(arch["deals"]), len(arch["cashflows"]))
        frm = dt.datetime(2000, 1, 1, tzinfo=dt.timezone.utc)
        to = dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=1)
        for d in backend.history_deals_get(frm, to) or []:
            arch["deals"][str(d.ticket)] = {k: getattr(d, k, None) for k in DEAL_FIELDS}
        for c in cashflows:
            arch["cashflows"][f"{int(c['t'])}:{round(float(c['amount']), 2)}"] = c
        arch["account"].update({"currency": getattr(ai, "currency", None),
                                "balance": float(getattr(ai, "balance", 0) or 0),
                                "updated_at": int(time.time())})
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(arch, f, ensure_ascii=False, indent=1, default=str)
        os.replace(tmp, path)
        added = (len(arch["deals"]) - before[0], len(arch["cashflows"]) - before[1])
        if any(added):
            log(f"Archived {added[0]} new deal(s), {added[1]} cash flow(s) -> {path} "
                f"({len(arch['deals'])} deals kept)")
    except Exception as e:  # noqa: BLE001 -- the archive is best-effort
        log(f"Archive skipped: {e}")


def fetch_deals(backend, frm, to):
    deals = backend.history_deals_get(frm, to)
    if deals is None:
        log(f"history_deals_get returned None: {backend.last_error()}")
        return []
    # The window's start falls at an arbitrary moment, so a position opened before it
    # and closed inside it arrived as a lone exit deal. The importer cannot price a
    # trade from one leg: it filed it as an open position, at the EXIT time, with zero
    # P&L, and kept it that way. So every position the window touches is completed
    # from a wider read before anything is pushed.
    touched = {d.position_id for d in deals}
    wide = backend.history_deals_get(frm - dt.timedelta(days=LEG_LOOKBACK_DAYS), to)
    if wide:
        deals = [d for d in wide if d.position_id in touched]
    # Exclude deals belonging to positions that are STILL OPEN. Otherwise the
    # entry deal alone gets imported as an open trade, and when the position later
    # closes the re-import is dropped by TradeNote's dateUnix dedup — so the trade
    # stays stuck "open" and never shows its realised P&L. Import only complete
    # (closed) round-trips.
    open_positions = backend.positions_get() or []
    open_ids = {p.ticket for p in open_positions} | {getattr(p, "identifier", p.ticket) for p in open_positions}
    # Keep only actual trade deals (buy/sell) whose position has closed. Skip
    # balance/credit/correction entries too.
    return [d for d in deals
            if d.type in (DEAL_TYPE_BUY, DEAL_TYPE_SELL)
            and d.position_id not in open_ids]


def build_report_xlsx(account_login, server, deals):
    """Recreate the minimal MT5 'Trade History Report' structure TradeNote parses.
    Column order matters (positional): Time, Deal, Symbol, Type, Direction,
    Volume, Price, Order, Commission, Fee, Swap, Profit, Balance, Comment."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Trade History Report"])
    ws.append([])
    # TradeNote parses the account as the FIRST space-delimited token of this cell
    # (brokers.js: split(" ")[0]). Joining login + server with '@' (no spaces) makes
    # the whole "135174823@HFMarketsGlobal-Live8" survive as one account label, so
    # TradeNote's account filter shows both the MT5 number and the broker.
    ws.append(["Account:", f"{account_login}@{server}"])
    ws.append([])
    ws.append(["Deals"])
    ws.append(["Time", "Deal", "Symbol", "Type", "Direction", "Volume", "Price",
               "Order", "Commission", "Fee", "Swap", "Profit", "Balance", "Comment"])

    for d in deals:
        # d.time is a TRUE unix timestamp here -- the backend already subtracted
        # the broker's clock offset (see broker_time_to_utc), so this renders real
        # UTC. That is exactly what TradeNote's MT5 importer parses these digits
        # as (dayjs.utc in addTrades.js), which is what makes the app finally agree
        # with the wall clock. Note the string therefore no longer matches what the
        # terminal displays, because the terminal shows broker time.
        ts = dt.datetime.fromtimestamp(d.time, dt.timezone.utc).strftime("%Y.%m.%d %H:%M:%S")
        side = "buy" if d.type == DEAL_TYPE_BUY else "sell"
        direction = "in" if d.entry == DEAL_ENTRY_IN else "out"
        # The "Order" column carries the MT5 position_id, so TradeNote can key each
        # position as its own trade (two overlapping same-symbol positions would
        # otherwise net into one). All deals of one position share position_id.
        ws.append([ts, str(d.ticket), d.symbol, side, direction,
                   float(d.volume), float(d.price), str(d.position_id),
                   float(d.commission), float(d.fee), float(d.swap),
                   float(d.profit), 0, d.comment or ""])

    # Terminator: column A empty but column B filled so SheetJS keeps the row and
    # TradeNote's deal loop stops cleanly (empty rows get dropped by sheet_to_json).
    ws.append([None, "end"])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def push(cfg, xlsx_bytes):
    url = cfg.get("tradenote", "url").rstrip("/") + "/api/trades"
    api_key = cfg.get("tradenote", "api_key")
    body = {
        "selectedBroker": "metaTrader5",
        "uploadMfePrices": False,
        "data": base64.b64encode(xlsx_bytes).decode(),
    }
    r = requests.post(url, headers={"api-key": api_key, "Content-Type": "application/json"},
                      data=json.dumps(body), timeout=120)
    r.raise_for_status()
    return r.text.strip()


def account_financials(backend):
    """Totals AND the individual dated deposits/withdrawals from the account's
    balance-type deals. Deposits are positive balance ops, withdrawals negative.
    The dated list lets TradeNote drop the equity curve on the day money left.

    These are LIFETIME totals, so they come from backend.balance_deals() rather
    than the sliding trade window -- filtering the window would report only the
    most recent deposit as the total ever paid in."""
    deals = backend.balance_deals() or []
    deposit = sum(float(d.profit) for d in deals if d.profit > 0)
    withdrawal = sum(-float(d.profit) for d in deals if d.profit < 0)
    # d.time is a true UTC unix timestamp by now; keep it raw so the frontend
    # buckets it in the trade timezone, same as trades.
    cashflows = [
        {"t": int(d.time), "amount": float(d.profit),
         "type": "deposit" if d.profit > 0 else "withdrawal"}
        for d in deals if d.profit != 0
    ]
    return deposit, withdrawal, cashflows


def push_account(cfg, ai, deposit, withdrawal, cashflows=None):
    """Send the live account snapshot (balance/deposit/withdrawal/broker + dated
    cash flows) to TradeNote so the Dashboard can show it. Non-fatal: logged and
    swallowed."""
    try:
        url = cfg.get("tradenote", "url").rstrip("/") + "/api/account"
        api_key = cfg.get("tradenote", "api_key")
        body = {
            "login": ai.login,
            "server": ai.server,
            "currency": ai.currency,
            "balance": float(ai.balance),
            "deposit": deposit,
            "withdrawal": withdrawal,
            "cashFlows": cashflows or [],
        }
        r = requests.post(url, headers={"api-key": api_key, "Content-Type": "application/json"},
                          data=json.dumps(body), timeout=30)
        r.raise_for_status()
        log(f"Account snapshot pushed: balance={ai.balance} deposit={deposit:.2f} withdrawal={withdrawal:.2f}")
    except Exception as e:  # noqa: BLE001
        log(f"account snapshot push failed: {e}")


def _build_email_html(deals, total_profit, account_line, tradenote_url):
    """Render the reminder as a self-contained HTML email (inline styles only, so
    it renders the same in Gmail/Outlook which strip <style> blocks)."""
    rows = []
    for d in sorted(deals, key=lambda x: x.time):
        # d.time is true UTC by now, so this is a real UTC time (not broker time).
        when = dt.datetime.fromtimestamp(d.time, dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        side = "BUY" if d.type == DEAL_TYPE_BUY else "SELL"
        side_color = "#16a34a" if d.type == DEAL_TYPE_BUY else "#dc2626"
        leg = "in" if d.entry == DEAL_ENTRY_IN else ("out" if d.entry == DEAL_ENTRY_OUT else "—")
        p = float(d.profit)
        p_color = "#16a34a" if p > 0 else ("#dc2626" if p < 0 else "#6b7280")
        rows.append(f"""
          <tr>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;color:#6b7280;font-variant-numeric:tabular-nums;white-space:nowrap;">{when}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;font-weight:600;color:#111827;">{d.symbol}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;"><span style="color:{side_color};font-weight:700;">{side}</span> <span style="color:#9ca3af;font-size:12px;">{leg}</span></td>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;text-align:right;color:#111827;font-variant-numeric:tabular-nums;">{float(d.volume):g}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;text-align:right;color:#111827;font-variant-numeric:tabular-nums;">{float(d.price):.2f}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #eef0f3;text-align:right;font-weight:600;color:{p_color};font-variant-numeric:tabular-nums;">{p:+.2f}</td>
          </tr>""")

    total_color = "#16a34a" if total_profit > 0 else ("#dc2626" if total_profit < 0 else "#6b7280")
    cta = (f'<a href="{tradenote_url}" style="display:inline-block;background:#4f46e5;color:#ffffff;'
           f'text-decoration:none;font-weight:600;padding:11px 20px;border-radius:8px;font-size:14px;">'
           f'Open TradeNote →</a>') if tradenote_url else ""

    return f"""\
<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f4f5f7;">
  <div style="display:none;max-height:0;overflow:hidden;">{len(deals)} new MT5 deal(s) synced — total {total_profit:+.2f}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
        <tr><td style="background:linear-gradient(135deg,#4f46e5,#7c3aed);padding:22px 28px;">
          <div style="color:#e0e7ff;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;">TradeNote · MT5 Sync</div>
          <div style="color:#ffffff;font-size:20px;font-weight:700;margin-top:4px;">{len(deals)} new deal(s) synced</div>
          <div style="color:#c7d2fe;font-size:13px;margin-top:6px;">{account_line}</div>
        </td></tr>
        <tr><td style="padding:20px 28px 8px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #eef0f3;border-radius:10px;border-collapse:separate;overflow:hidden;">
            <thead><tr style="background:#fafbfc;">
              <th style="padding:9px 12px;text-align:left;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Time</th>
              <th style="padding:9px 12px;text-align:left;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Symbol</th>
              <th style="padding:9px 12px;text-align:left;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Side</th>
              <th style="padding:9px 12px;text-align:right;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Vol</th>
              <th style="padding:9px 12px;text-align:right;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Price</th>
              <th style="padding:9px 12px;text-align:right;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:#9ca3af;">Profit</th>
            </tr></thead>
            <tbody>{''.join(rows)}
              <tr><td colspan="5" style="padding:10px 12px;text-align:right;font-weight:600;color:#374151;">Total (raw deals)</td>
                  <td style="padding:10px 12px;text-align:right;font-weight:700;color:{total_color};font-variant-numeric:tabular-nums;">{total_profit:+.2f}</td></tr>
            </tbody>
          </table>
        </td></tr>
        <tr><td style="padding:8px 28px 4px;">
          <div style="font-size:13px;font-weight:700;color:#111827;margin-bottom:6px;">Finish your journal</div>
          <div style="font-size:13px;color:#4b5563;line-height:1.7;">
            📸 Add screenshots of your setups<br>
            📝 Write your notes / journaling<br>
            🏷️ Tag your strategy &amp; satisfaction
          </div>
        </td></tr>
        <tr><td style="padding:18px 28px 26px;">{cta}</td></tr>
        <tr><td style="padding:14px 28px;background:#fafbfc;border-top:1px solid #eef0f3;">
          <div style="font-size:11px;color:#9ca3af;">Automated by the MT5 → TradeNote sync. You receive this only when new deals close.</div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>"""


def notify_email(cfg, deals, resp, account_info=None):
    """Send a reminder email after new deals were synced. Non-fatal: any failure
    is logged and swallowed so it never breaks the sync itself.

    Secrets come from the [notify] section of config.ini; the Gmail app password
    can also be supplied via the GMAIL_APP_PASSWORD environment variable."""
    if not cfg.has_section("notify"):
        return
    if not cfg.getboolean("notify", "enabled", fallback=False):
        return

    sender = cfg.get("notify", "sender", fallback="").strip()
    recipient = cfg.get("notify", "recipient", fallback=sender).strip() or sender
    host = cfg.get("notify", "smtp_host", fallback="smtp.gmail.com").strip()
    port = cfg.getint("notify", "smtp_port", fallback=587)
    app_password = cfg.get("notify", "app_password", fallback="").strip()
    if not app_password:
        app_password = os.environ.get("GMAIL_APP_PASSWORD", "")
    # Gmail shows app passwords in 4-char groups; the spaces are cosmetic.
    app_password = app_password.replace(" ", "")

    if not sender or not app_password:
        log("notify: sender/app_password not set, skipping email")
        return

    # Summarise the synced deals for the reminder.
    symbols = {}
    total_profit = 0.0
    for d in deals:
        symbols[d.symbol] = symbols.get(d.symbol, 0) + 1
        total_profit += float(d.profit)
    sym_line = ", ".join(f"{s} ({n})" for s, n in sorted(symbols.items())) or "-"
    count = len(deals)
    tradenote_url = cfg.get("tradenote", "url", fallback="").rstrip("/")

    if account_info is not None:
        account_line = (f"Account {account_info.login} @ {account_info.server} "
                        f"({account_info.currency})")
    else:
        account_line = "MetaTrader 5"

    subject = f"TradeNote: {count} new MT5 deal(s) synced ({total_profit:+.2f})"

    # Plain-text fallback for clients that don't render HTML.
    text_body = "\n".join([
        f"{count} new deal(s) were just synced from MetaTrader 5 into TradeNote.",
        account_line,
        "",
        f"Symbols: {sym_line}",
        f"Total profit (raw deals): {total_profit:+.2f}",
        "",
        "Reminder - open TradeNote and finish these trades:",
        "  - add screenshots of your setups",
        "  - write your notes / journaling",
        "  - tag your strategy and satisfaction",
        "",
        f"TradeNote: {tradenote_url}" if tradenote_url else "",
    ]).strip()

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient
    msg.set_content(text_body)
    msg.add_alternative(
        _build_email_html(deals, total_profit, account_line, tradenote_url),
        subtype="html",
    )

    try:
        with smtplib.SMTP(host, port, timeout=30) as s:
            s.starttls()
            s.login(sender, app_password)
            s.send_message(msg)
        log(f"notify: reminder email sent to {recipient}")
    except Exception as e:  # noqa: BLE001 - never let email break the sync
        log(f"notify: failed to send email: {e}")


def parse_args():
    """--lookback-days / --force exist for RECOVERY runs. The scheduled every-minute
    sync uses the config's small window and the watermark, which is right for steady
    state but means a day that was stored wrong can never be revisited once it falls
    out of that window. Re-importing a wide window rebuilds those days from the
    broker's own history:  python mt5_sync.py --lookback-days 60 --force"""
    import argparse
    p = argparse.ArgumentParser(description="MT5 -> TradeNote sync")
    p.add_argument("--lookback-days", type=int, default=None,
                   help="override [sync] lookback_days for this run (recovery)")
    p.add_argument("--force", action="store_true",
                   help="push even when no deal is newer than the stored watermark")
    p.add_argument("--check-account", action="store_true",
                   help="only report whether the logged-in account may sync (exit 0 yes, 3 no); sends nothing")
    return p.parse_args()


def main():
    args = parse_args()
    cfg = load_config()
    state = load_state()

    # Bind the sync to the project's lifecycle: do nothing (and never touch/launch
    # MT5) unless TradeNote is actually running. Stop the project -> sync stops.
    if not tradenote_up(cfg):
        log("TradeNote not reachable -- skipping (sync only runs while the project is up).")
        if args.check_account:      # never read as "allowed" (exit 0) when it could not ask
            sys.exit(1)
        return

    # --- Sliding window, not a moving watermark --------------------------------
    # Two facts drive this design:
    #
    # 1. MT5 returns deal times in *broker-server* time, which the API hands back
    #    ahead of the host clock (HFMarkets is UTC+3, so a trade the terminal shows
    #    at 21:37 comes back as ~04:37 next day on a UTC+7 host). If we cap the
    #    query at the host's "now", the newest deals sit just beyond it and are
    #    never pulled -- which is exactly why nothing showed up. So the upper bound
    #    is padded two days into the future; the lower bound is a fixed lookback.
    #
    # 2. TradeNote dedups imports by dateUnix (see useImportTrades), so re-sending
    #    the same window every run never creates duplicates, and always re-pairs a
    #    trade's open+close deals even when they landed in different runs. That
    #    makes a fixed sliding window both correct and self-healing -- a failed run
    #    is simply recovered by the next one, with no watermark to corrupt.
    #
    # We still keep a watermark ("last_deal_unix", the newest deal time pushed) but
    # use it ONLY to detect whether anything new arrived -- so a 1-minute schedule
    # doesn't push (or email) on every tick when nothing has changed.
    lookback_days = args.lookback_days if args.lookback_days is not None else cfg.getint("sync", "lookback_days", fallback=2)
    now = dt.datetime.now()
    frm = now - dt.timedelta(days=lookback_days)
    to = now + dt.timedelta(days=2)
    log(f"Sync window (sliding): {frm:%Y-%m-%d %H:%M} -> {to:%Y-%m-%d %H:%M}")

    backend = pick_backend(cfg)

    # Don't wake a closed terminal. mt5.initialize() would auto-launch MT5 if it's
    # not running, so a 1-minute schedule kept re-opening it after you closed it.
    # Skip the run instead; syncing resumes automatically once MT5 is open again.
    # The bridge backend answers this from the export file's age instead.
    if not backend.terminal_running():
        log("MT5 terminal not running -- skipping (won't auto-launch it).")
        if args.check_account:
            sys.exit(1)
        return

    info = connect(cfg, backend)
    # Before anything is read or sent: is THIS login one the TradeNote user allowed?
    label = f"{info.login}@{info.server}"
    allowed, why = account_allowed(cfg, label)
    if args.check_account:
        log(f"Account {label}: {'allowed to sync' if allowed else 'NOT allowed to sync -- ' + why}")
        backend.shutdown()
        sys.exit(0 if allowed else 3)
    if not allowed:
        log(f"Account {label} is not allowed to sync -- nothing sent. {why}")
        backend.shutdown()
        return
    if backend.broker_offset() is None:
        log("Broker clock offset not trustworthy yet -- skipping this run rather than "
            "importing trades at the wrong times.")
        backend.shutdown()
        return
    # Catch-up: if TradeNote's newest trade for this account is older than the
    # window (machine was off, or a new machine), reach back far enough to refill the
    # gap. An explicit --lookback-days is taken as written.
    if args.lookback_days is None:
        asked, server_last = server_last_trade(cfg, label)
        if asked:
            max_days = cfg.getint("sync", "max_catchup_days", fallback=DEFAULT_MAX_CATCHUP_DAYS)
            wider = catchup_from(now, lookback_days, server_last, max_days)
            if wider < frm and BROKER_DST == "none" and crosses_dst_switch(wider, now):
                # Refuse rather than guess: a wrong hour here duplicates trades.
                log(f"Catch-up NOT done: it would reach back to {wider:%Y-%m-%d}, across a broker "
                    "DST switch, and [mt5] broker_dst is not set (HFMarkets: eu), so older deals "
                    "would be filed an hour off. Set it in config.ini, or pass --lookback-days.")
            elif wider < frm:
                frm = wider
                since = ("it holds no trades for this account yet" if server_last is None else
                         f"its newest trade is {dt.datetime.fromtimestamp(server_last):%Y-%m-%d %H:%M}")
                log(f"Catching up: {since} -> window starts {frm:%Y-%m-%d %H:%M} "
                    f"(at most {max_days} days back; raise [sync] max_catchup_days or pass --lookback-days for more).")
    # Everything below is about ONE account -- whichever the terminal is logged
    # into right now. Its state is read only now, because until connect() returns
    # there is no login to look it up by.
    acct_state = account_state(state, info.login)
    last_deal_unix = 0 if args.force else int(acct_state.get("last_deal_unix", 0))
    try:
        # Refresh the account snapshot (balance/deposit/withdrawal) so the
        # Dashboard stays current even on ticks with no new trades -- but only
        # when it actually differs from what was pushed last time.
        #
        # Pushing unconditionally rewrote the _User document on every run. On a
        # one-minute schedule that meant the database "changed" every minute even
        # while idle, which defeats change-detection elsewhere (the scheduled R2
        # backup would upload every couple of minutes forever) for no benefit.
        ai = backend.account_info()
        deposit, withdrawal, cashflows = account_financials(backend)
        account_sig = json.dumps({
            "login": getattr(ai, "login", None),
            "balance": round(float(getattr(ai, "balance", 0) or 0), 2),
            "deposit": round(deposit, 2),
            "withdrawal": round(withdrawal, 2),
            "cashflows": sorted((int(c["t"]), round(float(c["amount"]), 2)) for c in cashflows),
        }, sort_keys=True)
        if args.force or account_sig != acct_state.get("last_account_sig"):
            push_account(cfg, ai, deposit, withdrawal, cashflows)
            acct_state["last_account_sig"] = account_sig
            save_state(state)
        else:
            log("Account snapshot unchanged -- not re-pushing.")

        archive_history(backend, ai, cashflows)

        deals = fetch_deals(backend, frm, to)
        new_deals = [d for d in deals if d.time > last_deal_unix]
        log(f"Fetched {len(deals)} trade deal(s) in window, {len(new_deals)} new")
        if not new_deals:
            log("Nothing new to sync.")
            return
        # Push the FULL window (not just the new deals) so TradeNote always sees
        # both legs of every trade and can pair them; its dateUnix dedup drops the
        # ones already stored.
        xlsx = build_report_xlsx(ai.login, ai.server, deals)
        resp = push(cfg, xlsx)
        log(f"TradeNote response: {resp}")
        # Advance THIS account's watermark to the newest deal we've now pushed.
        acct_state["last_deal_unix"] = max(d.time for d in deals)
        save_state(state)
        # Email reminder disabled for now (not needed yet). Re-enable by
        # uncommenting the call below; the notify_email() helper and its
        # [notify] config are left in place.
        # Email summarises only the genuinely new deals, not the whole window.
        # notify_email(cfg, new_deals, resp, ai)
        log("Done.")
    finally:
        backend.shutdown()


if __name__ == "__main__":
    main()
