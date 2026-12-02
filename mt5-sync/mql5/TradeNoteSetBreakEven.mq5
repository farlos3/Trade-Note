//+------------------------------------------------------------------+
//|                                       TradeNoteSetBreakEven.mq5  |
//|  Script (kept for when it is wanted): sets every position on this |
//|  chart's symbol so the whole basket closes at break-even (~0).    |
//|                                                                   |
//|  The price is read from the TradeNoteBreakEven indicator's gold   |
//|  line on this chart (object "TN_BE_line"), so it is exactly the   |
//|  price on screen and the formula lives in one place. Attach the   |
//|  indicator first.                                                 |
//|                                                                   |
//|  A script, not an EA, so it runs on the same chart as a trading   |
//|  EA (e.g. ZoneLock). Double-click it in the Navigator or give it  |
//|  a hotkey (right-click > Set Hotkey). Asks before changing        |
//|  anything. Needs Algo Trading on.                                 |
//|                                                                   |
//|  The line is a BID price. A long closes at the bid, so its stop   |
//|  goes on the line; a short closes at the ask, so its stop goes at |
//|  line + spread. Whichever side of the market that is decides TP   |
//|  or SL; the position's other stop is left as it was.              |
//+------------------------------------------------------------------+
#property copyright "TradeNote"
#property version   "1.00"
#property strict

#include <Trade/Trade.mqh>

#define BE_LINE "TN_BE_line"   // drawn by TradeNoteBreakEven
#define TITLE   "TradeNote Break-Even"

void OnStart()
{
   if(ObjectFind(0, BE_LINE) < 0)
   {
      MessageBox("No break-even line on this chart.\nAttach the TradeNoteBreakEven indicator "
                 "(or there is nothing to set: no positions / hedged flat).", TITLE, MB_ICONINFORMATION);
      return;
   }
   double be = ObjectGetDouble(0, BE_LINE, OBJPROP_PRICE);
   int count = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
      if(PositionGetTicket(i) != 0 && PositionGetString(POSITION_SYMBOL) == _Symbol) count++;
   if(count == 0 || be <= 0)
   {
      MessageBox("No open positions on " + _Symbol + ".", TITLE, MB_ICONINFORMATION);
      return;
   }
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
   {
      MessageBox("Turn on Algo Trading first.", TITLE, MB_ICONWARNING);
      return;
   }
   string px = DoubleToString(be, _Digits);
   if(MessageBox(StringFormat("Setup : Break-Even (%s)\n\nSet TP/SL of all %d position(s) on %s so they close together at %s?",
                              px, count, _Symbol, px), TITLE, MB_OKCANCEL | MB_ICONQUESTION) != IDOK)
      return;

   CTrade trade;
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double spread = MathMax(0.0, ask - bid);
   double minDist = MathMax((double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL), 1.0) * _Point;
   int done = 0, total = 0;
   string errors = "";
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0 || PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      total++;
      bool isBuy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
      double sl = PositionGetDouble(POSITION_SL), tp = PositionGetDouble(POSITION_TP);
      double target = NormalizeDouble(isBuy ? be : be + spread, _Digits);
      double closePx = isBuy ? bid : ask;
      if(MathAbs(target - closePx) < minDist)
      {
         errors += StringFormat("\n#%I64u: too close to the market", ticket);
         continue;
      }
      // Beyond the market in the position's favour = TP, otherwise SL.
      if(isBuy ? target > closePx : target < closePx) tp = target; else sl = target;
      if(trade.PositionModify(ticket, sl, tp)) done++;
      else errors += StringFormat("\n#%I64u: %s", ticket, trade.ResultRetcodeDescription());
   }
   string msg = StringFormat("%d/%d position(s) set at %s", done, total, px);
   Print(TITLE, ": ", msg, errors);
   if(errors != "") MessageBox(msg + errors, TITLE, MB_ICONWARNING);
}
