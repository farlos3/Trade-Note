//+------------------------------------------------------------------+
//|                                             TradeNoteStats.mq5   |
//|  Shows Trades / Profit / Lot on the chart for Today, This week    |
//|  and This month, plus what is open right now.                     |
//|                                                                   |
//|  Days follow the TradeNote trade timezone (TradeTzUtcOffset, e.g. |
//|  +7 for Asia/Bangkok), not the broker clock, so the numbers match |
//|  TradeNote's daily view. A trade counts on the day it CLOSED.     |
//|                                                                   |
//|  An INDICATOR, not an EA: a chart holds one EA, and this must sit  |
//|  next to a trading EA (e.g. ZoneLock). Read-only, never trades.     |
//+------------------------------------------------------------------+
#property copyright "TradeNote"
#property version   "1.00"
#property strict
#property indicator_chart_window
#property indicator_plots 0

input int    TradeTzUtcOffset = 7;       // trade timezone, hours from UTC (Bangkok = 7)
input bool   OnlyThisSymbol   = false;   // true -> only the chart's symbol
input int    RefreshSeconds   = 1;       // redraw rate (indicators get no OnTrade)
input int    Corner           = CORNER_LEFT_UPPER;
input int    XOffset          = 12;
input int    YOffset          = 200;      // below One Click Trading + the TradeNoteBreakEven panel
input int    FontSize         = 10;
input color  TextColor        = clrWhiteSmoke;
input color  ProfitColor      = clrMediumSeaGreen;
input color  LossColor        = clrTomato;

#define PREFIX "TNStats_"

struct Stat { int trades; double profit; double lots; };

// Broker (server) clock minus UTC, rounded to the hour: deal times are server time.
int ServerOffsetSec()
{
   long diff = (long)TimeTradeServer() - (long)TimeGMT();
   return (int)(MathRound(diff / 3600.0) * 3600);
}

// Start of today / this week (Monday) / this month in the trade tz, as server time.
void PeriodStarts(datetime &day, datetime &week, datetime &month)
{
   datetime tradeNow = TimeGMT() + TradeTzUtcOffset * 3600;
   MqlDateTime t; TimeToStruct(tradeNow, t);
   datetime dayStart = tradeNow - (t.hour * 3600 + t.min * 60 + t.sec);
   int sinceMonday = (t.day_of_week + 6) % 7;
   datetime weekStart = dayStart - sinceMonday * 86400;
   datetime monthStart = dayStart - (t.day - 1) * 86400;
   int toServer = ServerOffsetSec() - TradeTzUtcOffset * 3600;
   day = dayStart + toServer; week = weekStart + toServer; month = monthStart + toServer;
}

void Add(Stat &s, bool isExit, double money, double vol)
{
   s.profit += money;
   if(isExit) { s.trades++; s.lots += vol; }
}

void Compute(Stat &d, Stat &w, Stat &m)
{
   ZeroMemory(d); ZeroMemory(w); ZeroMemory(m);
   datetime day, week, month;
   PeriodStarts(day, week, month);
   datetime from = MathMin(week, month);
   if(!HistorySelect(from, TimeTradeServer() + 86400)) return;
   int n = HistoryDealsTotal();
   for(int i = 0; i < n; i++)
   {
      ulong tk = HistoryDealGetTicket(i);
      if(tk == 0) continue;
      long type = HistoryDealGetInteger(tk, DEAL_TYPE);
      if(type != DEAL_TYPE_BUY && type != DEAL_TYPE_SELL) continue;   // skip deposits, credits, ...
      if(OnlyThisSymbol && HistoryDealGetString(tk, DEAL_SYMBOL) != _Symbol) continue;
      long entry = HistoryDealGetInteger(tk, DEAL_ENTRY);
      // One closed trade = one exit deal (a partial close counts as its own trade, like MT5 history).
      bool isExit = (entry == DEAL_ENTRY_OUT || entry == DEAL_ENTRY_INOUT || entry == DEAL_ENTRY_OUT_BY);
      double money = HistoryDealGetDouble(tk, DEAL_PROFIT) + HistoryDealGetDouble(tk, DEAL_SWAP)
                   + HistoryDealGetDouble(tk, DEAL_COMMISSION) + HistoryDealGetDouble(tk, DEAL_FEE);
      double vol = HistoryDealGetDouble(tk, DEAL_VOLUME);
      datetime t = (datetime)HistoryDealGetInteger(tk, DEAL_TIME);
      if(t >= day)   Add(d, isExit, money, vol);
      if(t >= week)  Add(w, isExit, money, vol);
      if(t >= month) Add(m, isExit, money, vol);
   }
}

void Line(int row, string text, color clr)
{
   string name = PREFIX + IntegerToString(row);
   if(ObjectFind(0, name) < 0)
   {
      ObjectCreate(0, name, OBJ_LABEL, 0, 0, 0);
      ObjectSetInteger(0, name, OBJPROP_CORNER, Corner);
      ObjectSetInteger(0, name, OBJPROP_ANCHOR,
         Corner == CORNER_RIGHT_UPPER || Corner == CORNER_RIGHT_LOWER ? ANCHOR_RIGHT_UPPER : ANCHOR_LEFT_UPPER);
      ObjectSetInteger(0, name, OBJPROP_SELECTABLE, false);
      ObjectSetInteger(0, name, OBJPROP_HIDDEN, true);
      ObjectSetString(0, name, OBJPROP_FONT, "Consolas");   // monospace so the columns line up
   }
   ObjectSetInteger(0, name, OBJPROP_XDISTANCE, XOffset);
   ObjectSetInteger(0, name, OBJPROP_YDISTANCE, YOffset + row * (FontSize + 8));
   ObjectSetInteger(0, name, OBJPROP_FONTSIZE, FontSize);
   ObjectSetInteger(0, name, OBJPROP_COLOR, clr);
   ObjectSetString(0, name, OBJPROP_TEXT, text);
}

color PnlColor(double v) { return v > 0 ? ProfitColor : v < 0 ? LossColor : TextColor; }

string Row(string label, Stat &s)
{
   return StringFormat("%-7s %6d  %+10.2f  %7.2f", label, s.trades, s.profit, s.lots);
}

void Draw()
{
   Stat d, w, m;
   Compute(d, w, m);

   int openCount = 0; double openLots = 0, floating = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      if(PositionGetTicket(i) == 0) continue;
      if(OnlyThisSymbol && PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      openCount++;
      openLots += PositionGetDouble(POSITION_VOLUME);
      floating += PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
   }

   string cur = AccountInfoString(ACCOUNT_CURRENCY);
   Line(0, StringFormat("TradeNote stats%s (%s, UTC%+d)", OnlyThisSymbol ? " " + _Symbol : "", cur, TradeTzUtcOffset), TextColor);
   Line(1, StringFormat("%-7s %6s  %10s  %7s", "", "Trades", "Profit", "Lot"), TextColor);
   Line(2, Row("Today", d), PnlColor(d.profit));
   Line(3, Row("Week", w), PnlColor(w.profit));
   Line(4, Row("Month", m), PnlColor(m.profit));
   Line(5, StringFormat("%-7s %6d  %+10.2f  %7.2f", "Open", openCount, floating, openLots), PnlColor(floating));
   ChartRedraw();
}

int OnInit()
{
   EventSetTimer(MathMax(1, RefreshSeconds));
   Draw();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   ObjectsDeleteAll(0, PREFIX);
}

void OnTimer() { Draw(); }

int OnCalculate(const int rates_total, const int prev_calculated, const int begin, const double &price[])
{
   return rates_total;   // nothing to plot; the timer draws the panel
}
