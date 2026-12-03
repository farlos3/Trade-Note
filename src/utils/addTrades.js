import { filteredTradesTrades, blotter, pAndL, tradeExcursionId, spinnerLoadingPage, currentUser, selectedBroker, tradesData, timeZoneTrade, uploadMfePrices, executions, tradeId, existingImports, trades, gotExistingTradesArray, existingTradesArray, brokerData, selectedTradovateTier, queryLimit, queryLimitExistingTrades, marketCloseTime } from '../stores/globals.js'
import { useBrokerHeldentrader, useBrokerInteractiveBrokers, useBrokerMetaTrader5, useBrokerTdAmeritrade, useBrokerTradeStation, useBrokerTradeZero, useTradovate, useNinjaTrader, useRithmic, useFundTraders, useTastyTrade, useTopstepX } from './brokers.js'
import { useChartFormat, useDateTimeFormat, useDecimalsArithmetic, useInitParse, useTimeFormat } from './utils.js'

/* MODULES */
import Parse from 'parse/dist/parse.min.js'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'
dayjs.extend(utc)
import isoWeek from 'dayjs/plugin/isoWeek.js'
dayjs.extend(isoWeek)
import timezone from 'dayjs/plugin/timezone.js'
dayjs.extend(timezone)
import duration from 'dayjs/plugin/duration.js'
dayjs.extend(duration)
import updateLocale from 'dayjs/plugin/updateLocale.js'
dayjs.extend(updateLocale)
import localizedFormat from 'dayjs/plugin/localizedFormat.js'
dayjs.extend(localizedFormat)
import customParseFormat from 'dayjs/plugin/customParseFormat.js'
dayjs.extend(customParseFormat)
import _ from 'lodash'
import axios from 'axios'
import Papa from 'papaparse';

let openPosition = false
let tradeAccounts = []
let tempExecutions = []
let tradedSymbols = []
let tradedStartDate = null
let tradedEndDate = null
let ohlcv = []
let mfePrices = []

let openPositionsFile = []
let openPositionsParse = []

let currentTradeId

export const testPost = async () => {
    return "test successful !!!!"
}

/**
 * Builds in-memory executions + trades from a pre-filled `tradesData` (used by the
 * manual "Add Order" popup). Unlike useImportTrades it does NOT call filterExisting
 * (which drops days already in the DB) nor blotter/pAndL — the caller merges the
 * result into the existing day document and recomputes blotter/pAndL itself.
 * openPositionsParse is cleared so a manual order is always a standalone trade.
 */
export async function useBuildManualTrades() {
    openPositionsParse.length = 0
    await createTempExecutions()
    await createExecutions()
    await createTrades()
}
/****************************
 * TRADES
 ****************************/
/**
 * Which account(s) each already-imported date already holds, {dateUnix: Set}.
 *
 * Paired with existingTradesArray, which records only the DATE. On its own that
 * date is enough to decide "already imported" for one account and wrong for two:
 * filterExisting drops the whole date, so importing the second account's
 * statement for a day the first account already traded was discarded in full and
 * reported as "Already imported date".
 */
const existingDayAccounts = new Map()

export async function useGetExistingTradesArray(param99, param0) {
    console.log(" -> Getting existing trades for filter")

    existingTradesArray.length = 0 // reinitialize, for API
    existingDayAccounts.clear()

    return new Promise(async (resolve, reject) => {
        try {
            let parseObject
            let query
            if (param99 === "api") {
                let ParseNode = param0
                parseObject = ParseNode.Object.extend("trades");
                query = new ParseNode.Query(parseObject);
                query.equalTo("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
            } else {
                parseObject = Parse.Object.extend("trades");
                query = new Parse.Query(parseObject);
            }
            query.descending("dateUnix");
            query.limit(queryLimitExistingTrades.value);
            const results = await query.find(param99 === "api" ? { useMasterKey: true } : "");
            for (let i = 0; i < results.length; i++) {
                const object = results[i];
                //console.log("unix time "+ object.get('dateUnix'));
                existingTradesArray.push(object.get('dateUnix'))
                const day = object.get('dateUnix')
                if (!existingDayAccounts.has(day)) existingDayAccounts.set(day, new Set())
                // A document written before the account column existed has none;
                // '' then means "belongs to whoever asks", preserving the old
                // single-account behaviour for data that predates the split.
                existingDayAccounts.get(day).add(object.get('account') || '')
            }
            gotExistingTradesArray.value = true
            console.log(" -> Finished getting existing trades for filter")
            //console.log(" -> ExistingTradesArray " + JSON.stringify(existingTradesArray))
            resolve()
        } catch (error) {
            throw new Error('Error useGetExistingTradesArray ' + error);
        }
    })
}

export async function useImportTrades(param1, param2, param3, param0) {
    return new Promise(async (resolve, reject) => {
        //console.log("param1 " + param1)
        //console.log("param2 " + param2)
        //console.log("param3 " + param3)
        console.log("\nIMPORTING FILE")
        // Using Papa Parse : https://www.papaparse.com/docs
        spinnerLoadingPage.value = true
        //spinnerLoadingPageText.value = "Importing file ..."
        //console.log(" got existing " + gotExistingTradesArray.value)
        let files
        let importFileError = false
        if (param2 == "file") {
            files = param1.target.files || param1.dataTransfer.files;
            if (!files.length) {
                spinnerLoadingPage.value = false
                return;
            }
        }


        const readAsText = async (param) => {
            return new Promise(async (resolve, reject) => {
                var reader = new FileReader();
                var vm = this;
                reader.onload = e => {
                    resolve(reader.result)
                };
                reader.readAsText(param[0]);
            })
        }

        const readAsArrayBuffer = async (param) => {
            return new Promise(async (resolve, reject) => {
                let reader = new FileReader();
                reader.onload = e => {
                    resolve(reader.result);
                };
                reader.readAsArrayBuffer(param[0]);
            })
        }

        const importFileErrorFunction = (param) => {
            importFileError = true
            spinnerLoadingPage.value = false
            // Guard browser-only APIs: on the server-side /api/trades path there is no
            // `document`/`alert`, and referencing them throws an uncaught ReferenceError
            // that crashes the whole Node process.
            if (typeof document !== 'undefined') {
                const file = document.querySelector('#tradesInput');
                if (file) file.value = '';
                alert("ERROR IN UPLOAD FILE\n" + param)
            } else {
                console.log("ERROR IN UPLOAD FILE: " + param)
            }
        }

        let fileInput
        if (param3) {
            selectedBroker.value = param3

        }

        let readAsTextArray = ["tradeZero", "template", "tdAmeritrade", "interactiveBrokers" , "tradovate", "ninjaTrader", "heldentrader", "rithmic", "fundTraders", "tastyTrade", "topstepX"]
        if (readAsTextArray.includes(selectedBroker.value)) {
            if (param2 == "api") {
                fileInput = param1
            } else {
                fileInput = await readAsText(files)
            }
        }

        let readAsArrayBufferArray = ["metaTrader5"]
        if (readAsArrayBufferArray.includes(selectedBroker.value)) {
            if (param2 == "api") {
                fileInput = param1
            } else {
                fileInput = await readAsArrayBuffer(files)
            }
        }

        /****************************
         * TRADEZERO
         ****************************/

        if (selectedBroker.value == "tradeZero" || selectedBroker.value == "template") {
            console.log(" -> TradeZero / Template")
            await useBrokerTradeZero(fileInput).catch(error => {
                console.log(" errror " + error)
                importFileErrorFunction(error)
            })
        }

        /****************************
         * METATRADER 5
         ****************************/
        if (selectedBroker.value == "metaTrader5") {
            console.log(" -> MetaTrader 5")
            await useBrokerMetaTrader5(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * TD AMERITRADE
         ****************************/
        if (selectedBroker.value == "tdAmeritrade") {
            console.log(" -> TD Ameritrade")
            await useBrokerTdAmeritrade(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * TRADESTATION
         ****************************/
        if (selectedBroker.value == "tradeStation") {
            console.log(" -> Trade Station")
            fileInput = brokerData.value
            //console.log("file input "+fileInput)
            await useBrokerTradeStation(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * INTERACTIVE BROKERS
         ****************************/
        if (selectedBroker.value == "interactiveBrokers") {
            console.log(" -> Interactive Brokers")
            await useBrokerInteractiveBrokers(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * TRADOVATE
         ****************************/
        if (selectedBroker.value == "tradovate") {
            console.log(" -> Tradovate")
            console.log(' -> Selected tier ' + selectedTradovateTier.value)
            if (!selectedTradovateTier.value) {
                alert("Select commision plan")
                spinnerLoadingPage.value = false
                return
            }
            await useTradovate(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * NINJATRADER
         ****************************/
        if (selectedBroker.value == "ninjaTrader") {
            console.log(" -> NinjaTrader")
            await useNinjaTrader(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * HELDENTRADER
         ****************************/
        if (selectedBroker.value == "heldentrader") {
            console.log(" -> Heldentrader")
            await useBrokerHeldentrader(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
        * RITHMIC
        ****************************/
        if (selectedBroker.value == "rithmic") {
            console.log(" -> Rithmic")
            await useRithmic(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * FUNDTRADERS
         ****************************/
        if (selectedBroker.value == "fundTraders") {
            console.log(" -> FundTraders")
            await useFundTraders(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * TASTYTRADE
         ****************************/
        if (selectedBroker.value == "tastyTrade") {
            console.log(" -> TastyTrade")
            await useTastyTrade(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }

        /****************************
         * TOPSTEPX
         ****************************/
        if (selectedBroker.value == "topstepX") {
            console.log(" -> TopstepX")
            await useTopstepX(fileInput).catch(error => {
                importFileErrorFunction(error)
            })
        }


        /****************************
        * CREATE EXECUTIONS, TRADES
        ****************************/
        const create = async () => {
            await createTempExecutions().catch((error) => {
                if (param2 != "api") {
                    alert("Error in upload file (" + error + ")")
                }
            })

            await createExecutions()

            if (currentUser.value.hasOwnProperty('apis') && (currentUser.value.apis.findIndex(obj => obj.provider === 'polygon' || obj.provider === 'databento') > -1) && uploadMfePrices.value) {

                let databentoIndex = currentUser.value.apis.findIndex(obj => obj.provider === "databento")
                let polygonIndex = currentUser.value.apis.findIndex(obj => obj.provider === "polygon")

                if (databentoIndex > -1 && currentUser.value.apis[databentoIndex].key != "") {
                    try {
                        await useGetOHLCV("databento", param2);
                    } catch (error) {
                        if (param2 != "api") {
                            alert("Error getting OHLCV (" + error + ")")
                        }
                        reject("Error getting OHLCV (" + error + ")")
                        return; // stop the function execution
                    }
                } else if (polygonIndex > -1 && currentUser.value.apis[polygonIndex].key != "") {
                    try {
                        await useGetOHLCV("polygon", param2);
                    } catch (error) {
                        if (param2 != "api") {
                            alert("Error getting OHLCV (" + error + ")")
                        }
                        reject("Error getting OHLCV (" + error + ")")
                        return; // stop the function execution
                    }
                } else {
                    console.log(" -> No APIs stored for MFE and charts")
                }
            }
            
            await getOpenPositionsParse(param2, param0)
            await createTrades()
            // API (MT5 sync) re-sends the full window every run and upserts each
            // day (see useUploadTrades), so DON'T drop already-imported days here —
            // dropping them by dateUnix loses later same-day trades (a 2nd/3rd trade
            // on a day that was first imported with only one). Manual imports still
            // dedup to avoid re-adding a file you already uploaded.
            if (param2 !== "api") await filterExisting("trades")
            await useCreateBlotter()
            await useCreatePnL()


            await (spinnerLoadingPage.value = false)
            resolve()

        }

        const retryFunction = (callback, delay, tries) => {

            if (tries && callback() !== true) {
                setTimeout(retryFunction.bind(this, callback, delay, tries - 1), delay);
            } else {
                //if still false, send alert else create
                if (!gotExistingTradesArray.value) {
                    spinnerLoadingPage.value = false
                    alert("TradeNote didn't have enough time to fetch existing trades from database before parsing your file. Please refresh the page and wait a little bit longer before adding your file and thus giving TradeNote some more time to run this background job.")
                    return;
                }
                if (!importFileError) {
                    create()
                } else {
                    return
                }
            }
        }

        const callbackFunction = () => {
            console.log(" -> Waiting for existing trades");
            return gotExistingTradesArray.value
        }

        if (gotExistingTradesArray.value) {
            if (!importFileError) {
                create()
            } else {
                return
            }
        } else {
            retryFunction(callbackFunction, 1000, 10);
        }

    })
}

async function createTempExecutions() {
    return new Promise(async (resolve, reject) => {
        console.log("\nCREATING TEMP EXECUTION")

        //spinnerLoadingPageText.value = "Creating temp executions"
        const keys = Object.keys(tradesData);
        var temp = [];
        var i = 0

        var lastId
        var x


        tempExecutions.length = 0 // reinitialize, for API
        tradedSymbols.length = 0 // reinitialize, for API

        for (const key of keys) {
            try {
                let temp2 = {};
                temp2.account = tradesData[key].Account
                temp2.broker = selectedBroker.value
                // Carried through to the trade grouping so MT5 keys each position
                // as its own trade (see createTrades' groupBy). Empty for brokers
                // that don't supply it — their grouping is unchanged.
                temp2.positionId = tradesData[key].PositionId || ""
                if (!tradeAccounts.includes(tradesData[key].Account)) tradeAccounts.push(tradesData[key].Account)
                /*usDate = dayjs.tz("07/22/2021 00:00:00", 'MM/DD/YYYY 00:00:00', "UTC")
                //frDate = usDate.tz("Europe/Paris")
                console.log("date "+usDate+" and fr ")*/
                const dateArrayTD = tradesData[key]['T/D'].split('/');
                //console.log("dateArrayTD " + dateArrayTD)
                const formatedDateTD = dateArrayTD[2] + "-" + dateArrayTD[0] + "-" + dateArrayTD[1]
                //console.log("formatedDateTD " + formatedDateTD)

                // Which DAY a deal belongs to. For every other broker the export's date is
                // already the trade timezone's date, so it is used as is. An MT5 deal's
                // date is the UTC date (the sync writes UTC; see execTime below), so a
                // Bangkok trade between 00:00 and 07:00 used to land on the PREVIOUS day,
                // and the History page, the calendar and any per-day number disagreed
                // with the trader's own day. Its day is now the trade timezone's
                // calendar day of the same instant. Only the bucket moves: execTime
                // below is still built from the UTC date and time, unchanged.
                //
                // Behind MT5_DAY_BUCKETS=trade-tz (server env) until the stored history
                // has been re-filed (mt5-sync/rebucket_days.py). Switching it on alone
                // would be worse than leaving it off: the day upsert keeps a stored day
                // that holds more trades than the new import, so a trade moving to the
                // next day would then exist on BOTH days. Off, nothing changes.
                const tzDayBuckets = typeof process !== 'undefined' && process.env
                    && process.env.MT5_DAY_BUCKETS === 'trade-tz'
                const mt5Day = tzDayBuckets && selectedBroker.value === 'metaTrader5'
                    ? dayjs.utc(formatedDateTD + " " + tradesData[key]['Exec Time']).tz(timeZoneTrade.value).format('YYYY-MM-DD')
                    : null
                temp2.td = dayjs.tz(mt5Day || formatedDateTD, timeZoneTrade.value).unix()

                const dateArraySD = tradesData[key]['S/D'].split('/');
                const formatedDateSD = dateArraySD[2] + "-" + dateArraySD[0] + "-" + dateArraySD[1]
                temp2.sd = dayjs.tz(mt5Day || formatedDateSD, timeZoneTrade.value).unix()

                temp2.currency = tradesData[key].Currency;
                temp2.type = tradesData[key].Type;
                temp2.side = tradesData[key].Side;
                if (temp2.side == "B") {
                    temp2.strategy = "long"
                }
                if (temp2.side == "S") {
                    temp2.strategy = "long"
                }
                if (temp2.side == "BC") {
                    temp2.strategy = "short"
                }
                if (temp2.side == "SS") {
                    temp2.strategy = "short"
                }
                temp2.symbol = tradesData[key].Symbol.replace(".", "_")
                temp2.symbolOriginal = tradesData[key].SymbolOriginal
                temp2.quantity = parseFloat(tradesData[key].Qty);
                temp2.price = parseFloat(tradesData[key].Price);

                // The MT5 sync writes each deal's time as real UTC: mt5_sync.py now
                // subtracts the broker's clock offset at the point the data enters
                // (broker_time_to_utc), so these digits are UTC and parsing them as
                // UTC is correct. They used to be the BROKER's wall clock parsed the
                // same way, which silently shifted every trade by the broker's offset
                // -- a UTC+3 broker put a 16:41 Bangkok entry on screen as 19:41.
                // Parsing as timeZoneTrade would be wrong for a different reason: it
                // would re-shift by that timezone's offset. Every other broker's export
                // genuinely is in the trade timezone, so only MT5 needs the UTC parse.
                //
                // NOTE: a report exported by hand from the MT5 terminal is still in
                // BROKER time, so importing one directly is off by the broker offset.
                // The sync path is the corrected one.
                const execDateTime = formatedDateTD + " " + tradesData[key]['Exec Time']
                temp2.execTime = selectedBroker.value === 'metaTrader5'
                    ? dayjs.utc(execDateTime).unix()
                    : dayjs.tz(execDateTime, timeZoneTrade.value).unix()
                let tempId = "e" + temp2.execTime + "_" + temp2.symbol.replace(".", "_") + "_" + temp2.type + "_" + temp2.side;
                // It happens that two or more trades happen at the same (second) time. So we need to differentiated them
                if (tempId != lastId) {
                    x = 1
                    temp2.id = tempId + "_" + x
                    lastId = tempId
                    //console.log("last id "+lastId)
                } else {
                    x++
                    temp2.id = tempId + "_" + x
                }
                temp2.commission = parseFloat(tradesData[key].Comm);
                temp2.sec = parseFloat(tradesData[key].SEC);
                temp2.taf = parseFloat(tradesData[key].TAF);
                temp2.nscc = parseFloat(tradesData[key].NSCC);
                temp2.nasdaq = parseFloat(tradesData[key].Nasdaq);
                temp2.ecnRemove = parseFloat(tradesData[key]['ECN Remove']);
                temp2.ecnAdd = parseFloat(tradesData[key]['ECN Add']);
                temp2.grossProceeds = parseFloat(tradesData[key]['Gross Proceeds']);
                temp2.netProceeds = parseFloat(tradesData[key]['Net Proceeds']);
                temp2.clrBroker = tradesData[key]['Clr Broker'];
                temp2.liq = tradesData[key].Liq;
                temp2.note = tradesData[key].Note;
                temp2.trade = null;

                tempExecutions.push(temp2);
                //console.log(" tempExecutions " + JSON.stringify(tempExecutions));


                let index = tradedSymbols.findIndex(obj => obj.symbol === temp2.symbol)
                if (index === -1) {
                    let temp = {}
                    temp.symbol = temp2.symbol
                    temp.secType = temp2.type
                    tradedSymbols.push(temp)
                }

                if (tradedStartDate == null) {
                    //console.log("td type " + typeof + temp2.td)
                    tradedStartDate = temp2.td
                } else if (temp2.td < tradedStartDate) {
                    tradedStartDate = temp2.td
                }

                if (tradedEndDate == null) {
                    //console.log("td type " + typeof + temp2.td)
                    tradedEndDate = temp2.execTime
                } else if (temp2.execTime > tradedEndDate) {
                    tradedEndDate = temp2.execTime
                }
                //console.log(" tradedSymbols " + JSON.stringify(tradedSymbols));

                //console.log(" -> Trade start date " + tradedStartDate)
                //console.log(" -> Trade end date " + tradedEndDate)
                //console.log("temp " + JSON.stringify(temp2))

            } catch (error) {
                console.log("  --> ERROR " + error)
                reject(error)
            }
        }
        console.log(" -> Created temp executions");
        console.log(" -> Created traded symbols");
        resolve()
    })

}

async function createExecutions() {
    return new Promise(async (resolve, reject) => {
        console.log("\nCREATING EXECUTIONS")
        //spinnerLoadingPageText.value = "Creating executions"
        var a = _
            .chain(tempExecutions)
            .orderBy(["execTime"], ["asc"])
            .groupBy("td");

        for (let key in executions) delete executions[key]
        Object.assign(executions, JSON.parse(JSON.stringify(a)))
        //console.log("length "+Object.keys(executions).length)
        //check if object already exists



        //console.log('executions ' + JSON.stringify(executions))
        console.log(" -> Created");
        resolve()
    })
}

export const useCreateOHLCV = (param, param2) => {
    //console.log(" param "+JSON.stringify(param))
    return new Promise(async (resolve, reject) => {
        let papaParse = Papa.parse(param, { header: true })
        let tempArray = papaParse.data
        //console.log(' tempArray ' + JSON.stringify(tempArray))
        for (let index = 0; index < tempArray.length; index++) {
            const element = tempArray[index];
            if (element.ts_event) {

                //console.log(" ts_event " + element.ts_event)
                let NYTime = dayjs.tz(element.ts_event, "UTC").tz(timeZoneTrade.value).unix() // telling it's UTC time and converting to trade TZ

                let temp2 = {}
                temp2.v = Number(element.volume)
                temp2.o = Number(element.open)
                temp2.c = Number(element.close)
                temp2.h = Number(element.high)
                temp2.l = Number(element.low)
                temp2.t = NYTime * 1000
                param2.ohlcv.push(temp2)

            }

            if ((index + 1) === tempArray.length) {
                ohlcv.push(param2) // this is used for when adding trades
                //console.log(" -> ohlcv " + JSON.stringify(ohlcv))
                resolve(param2) // resolving only param2, used for daily.vue (because I just want to get back the created OHLC, not the full / existing ohlcv array)
            }

        }
    })
}

export const useGetOHLCV = (param, param2, param3, param4, param5) => { //param=databento/polygon, param2=api or other, param3+ is used for AddExcursions: param3=tradedSymbols, param4=tradedStartDate, param5=tradedEndDate
    return new Promise(async (resolve, reject) => {
        console.log("\nGETTING OHLCV from " + param)
        
        if (param3) tradedSymbols = param3
        if (param4) tradedStartDate = param4
        if (param5) tradedEndDate = param5
        
        //spinnerLoadingPageText.value = "Getting OHLCV"
        console.log(" Traded Symbols " + JSON.stringify(tradedSymbols))
        ohlcv.length = 0 // reinitialize, for API

        

        const asyncLoop = async () => {
            for (let i = 0; i < tradedSymbols.length; i++) { // I think that async needs to be for instead of foreach
                let temp = {}
                temp.symbol = tradedSymbols[i].symbol
                let databentoSymbol = temp.symbol
                let stype_in = "raw_symbol"

                console.log(" -> From date " + tradedStartDate)
                console.log(" -> To " + tradedEndDate)
                //let currentDateYesterday = dayjs().tz(timeZoneTrade.value).subtract(1, 'day').unix()
                //console.log(" currentDateYesterday "+currentDateYesterday)
                let toDate = dayjs(tradedEndDate * 1000).endOf('day').unix()
                //if (toDate > currentDateYesterday) toDate = dayjs(currentDateYesterday * 1000).subtract(7, 'hour').unix()
                console.log(" -> To date " + toDate)

                if (param === "databento") {
                    let dataset
                    temp.ohlcv = []

                    if (tradedSymbols[i].secType === "future") {
                        dataset = "GLBX.MDP3"
                        databentoSymbol = temp.symbol + ".c.0"
                        stype_in = "continuous"

                    } else if (tradedSymbols[i].secType === "stock") {
                        dataset = "XNAS.ITCH"

                    } else if (tradedSymbols[i].secType === "call" || tradedSymbols[i].secType === "put") {

                    } else if (tradedSymbols[i].secType === "forex") {

                    }
                    let index = currentUser.value.apis.findIndex(obj => obj.provider === 'databento')

                    let data =
                    {
                        'dataset': dataset,
                        'stype_in': stype_in,
                        'symbols': databentoSymbol,
                        'schema': 'ohlcv-1m',
                        'start': tradedStartDate * 1000000000,
                        'end': toDate * 1000000000,
                        'encoding': 'csv',
                        'pretty_px': 'true',
                        'pretty_ts': 'true',
                        'map_symbols': 'true',
                        'username': currentUser.value.apis[index].key
                    }

                    //console.log(" data "+JSON.stringify(data))
                    if (param2 === "api") {
                        try {
                            const username = currentUser.value.apis[index].key
                            const password = '';


                            let config = {
                                method: 'post',
                                maxBodyLength: Infinity,
                                url: "https://hist.databento.com/v0/timeseries.get_range",
                                headers: {
                                    'Content-Type': 'application/x-www-form-urlencoded',
                                    'Authorization': 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
                                },
                                data: data
                            };

                            axios.request(config)
                                .then(async (response) => {
                                    await useCreateOHLCV(response.data, temp)
                                    resolve()
                                })
                                .catch((error) => {
                                    console.log(" -> Error in databento response " + error)
                                    reject(error)
                                });

                        } catch (error) {
                            console.log(" -> Error getting databento " + error)
                            reject(error)
                        }
                    } else {
                        axios.post('/api/databento', data)
                            .then(async (response) => {
                                await useCreateOHLCV(response.data, temp)
                                resolve(ohlcv)
                            })
                            .catch((error) => {
                                console.log(" -> Error in databento response " + error)
                                reject(error)
                            });
                    }


                } else if (param === "polygon") {
                    axios.interceptors.response.use(undefined, (err) => {
                        const { config, message } = err;
                        if (err) {
                            console.log(" -> Interceptors status " + err.response.status)
                            console.log(" -> Interceptors data " + JSON.stringify(err.response.data))
                            console.log(" -> Interceptors message " + message)
                            //spinnerLoadingPageText.value = "Getting OHLCV - API limit reached - Retrying 60 seconds"
                        }
                        if (!config || !config.retry) {
                            return Promise.reject(err);
                        }

                        // If there is an error and the status is not 429, we just alert (return rejection). Else we continue and retry
                        if (err.response.status != 429) {
                            alert("Error getting OHLCV with message: " + message)
                            return Promise.reject(err);
                        }

                        config.retry -= 1;

                        const delayRetryRequest = new Promise((resolve) => {
                            setTimeout(() => {
                                console.log(" -> Retrying the request ", config.url);
                                resolve();
                            }, config.retryDelay || 1000);
                        });

                        return delayRetryRequest.then(() => axios(config));
                    });

                    // when request, can set retry times and retry delay time
                    let index = currentUser.value.apis.findIndex(obj => obj.provider === 'polygon')
                    await axios.get("https://api.polygon.io/v2/aggs/ticker/" + temp.symbol + "/range/1/minute/" + tradedStartDate * 1000 + "/" + toDate * 1000 + "?adjusted=true&sort=asc&limit=50000&apiKey=" + currentUser.value.apis[index].key, { retry: 5, retryDelay: 60000 })
                        .then((response) => {
                            //console.log(" -> data " + JSON.stringify(response))
                            //console.log(" -> ohlcvData " + JSON.stringify(ohlcvData))
                            temp.ohlcv = response.data.results
                            ohlcv.push(temp)
                            //console.log(" -> ohlcv " + JSON.stringify(ohlcv))
                            resolve(ohlcv)
                        })
                        .catch((error) => {

                            console.log(" -> Polygon api get error " + error.status);
                            reject(error)
                        })
                        .finally(function () {
                            // always executed
                        })
                }

            }

        }
        await asyncLoop()
    })
}

export const useGetMFEPrices = (tempExec, initEntryTime, initEntryPrice, trde, ohlcvParam) => {
    return new Promise(async (resolve, reject) => {
        console.log("  --> Getting MFE Price")

        if (ohlcvParam) {
            ohlcv = ohlcvParam //case when we add MFE from daily
        }

        let ohlcvSymbol = ohlcv[ohlcv.findIndex(f => f.symbol == tempExec.symbol)].ohlcv
        //todo exclude if trade in same minute timeframe

        //console.log(" ohlcvSymbol " + JSON.stringify(ohlcvSymbol))

        if (ohlcvSymbol != undefined) {
            //findIndex gets the first value. So, for entry, if equal, we take next candle. For exit, if equal, we use that candle
            let tempStartIndex = ohlcvSymbol.findIndex(n => n.t >= initEntryTime * 1000)
            let tempEndIndex = ohlcvSymbol.findIndex(n => n.t >= trde.exitTime * 1000) //findIndex returns the first element
            let tempStartTime = ohlcvSymbol[tempStartIndex]
            let tempEndTime = ohlcvSymbol[tempEndIndex]

            let startIndex
            let endIndex
            let startTime
            let endTime

            if (tempStartTime == initEntryTime) {
                startIndex = tempStartIndex + 1
                startTime = ohlcvSymbol[startIndex].t
            } else {
                startIndex = tempStartIndex
                startTime = ohlcvSymbol[tempStartIndex].t
            }

            if (tempEndTime == trde.exitTime) {
                endIndex = tempEndIndex
                endTime = tempEndTime
            } else {
                endIndex = tempEndIndex - 1
                endTime = ohlcvSymbol[tempEndIndex - 1].t
            }

            //console.log("   ----> Temp Start index " + tempStartIndex + ", temp end index " + tempEndIndex)
            //console.log("   ----> EntryTime " + initEntryTime + " and start time " + startTime)
            //console.log("   ----> ExitTime " + trde.exitTime + " and end time " + endTime)

            //Get market close index
            //iterate from exit time and check if same day and <= 4 hour
            let endTimeDay = dayjs(endTime).tz(timeZoneTrade.value).get("date")
            let endTimeMonth = dayjs(endTime).tz(timeZoneTrade.value).get("month") + 1
            let endTimeYear = dayjs(endTime).tz(timeZoneTrade.value).get("year")
            let endTimeDate = endTimeYear + "-" + endTimeMonth + "-" + endTimeDay + " "+ marketCloseTime.value //VERY IMPORTANT : if i want to apply US time, it needs to be in US format, that is YYYY-MM-DD
            //console.log(" -> End time date "+endTimeDate)
            //    
            let marketCloseDateTime = dayjs.tz(endTimeDate, timeZoneTrade.value)

            //console.log(" marketCloseDateTime "+marketCloseDateTime)

            let tempEndOfDayTimeIndex = ohlcvSymbol.findIndex(f => f.t >= marketCloseDateTime)
            let endOfDayTimeIndex = tempEndOfDayTimeIndex - 1
            //console.log(" -> End of day time index "+endOfDayTimeIndex+" and values are "+JSON.stringify(ohlcvSymbol[endOfDayTimeIndex]))

            /*let timeDayOfWeek = dayjs(endTime * 1000).tz(timeZoneTrade.value).day()
            console.log(" timeDayOfWeek "+timeDayOfWeek)
            let timeHour = dayjs(endTime * 1000).tz(timeZoneTrade.value).get('hour')
            let time
            let i = tempEndIndex - 1;
            while (i < ohlcvSymbol.length && endTimeOfWeek == timeDayOfWeek && timeHour < 17) {
                time = ohlcvSymbol[i].t
                timeDayOfWeek = dayjs(time * 1000).tz(timeZoneTrade.value).day()
                timeHour = dayjs(time * 1000).tz(timeZoneTrade.value).get('hour')
                    //console.log("time: "+time+", timeDayOfWeek "+timeDayOfWeek+" and hour "+timeHour)
                i++;
            }
            console.log(" -> Time "+time)
            //let tempEndOfDayTimeIndex = ohlcvSymbol.findIndex(f => f.t >= time)
            let endOfDayTimeIndex = tempEndOfDayTimeIndex - 1

            //console.log(" -> End of day time " + endOfDayTime)
            console.log(" -> end of day time index temp "+tempEndOfDayTimeIndex)
            console.log(" -> end of day time index "+endOfDayTimeIndex+"+ and values are "+JSON.stringify(ohlcvSymbol[endOfDayTimeIndex]))*/

            let tempMfe = {}
            //check is same timeframe
            if (endTime < startTime) { //entry and exit are in the same 1mn timeframe
                console.log("   ---> Trade is in same 1mn timeframe")

                tempMfe.tradeId = trde.id
                tempMfe.dateUnix = tempExec.td
                tempMfe.mfePrice = initEntryPrice
                mfePrices.push(tempMfe)

            } else {
                //we get the MFE price by iterating between entry and exit and then between exit up until price hits / equals entryprice, and at the latest the endOfDayTime
                let priceDifference
                let mfePrice = initEntryPrice

                if (trde.strategy == "long") {
                    priceDifference = trde.exitPrice - initEntryPrice
                }
                if (trde.strategy == "short") {
                    priceDifference = initEntryPrice - trde.exitPrice
                }

                console.log("   ---> Iterating between entry price and exit price")
                //console.log(" mfePrice 1 "+mfePrice)
                //console.log("priceDifference "+priceDifference)
                //console.log("initEntryPrice "+initEntryPrice)
                //console.log("trde.exitPrice "+trde.exitPrice)

                //console.log("    ----> Start index "+startIndex+ " and end index "+endIndex)
                for (let i = startIndex; i <= endIndex; i++) {
                    //console.log(" Symbole price "+ohlcvSymbol.h[i]+" at time "+ohlcvSymbol.t[i]+" and MFE "+mfePrice)
                    if (trde.strategy == "long" && ohlcvSymbol[i].h > trde.exitPrice && ohlcvSymbol[i].h > mfePrice) mfePrice = ohlcvSymbol[i].h
                    if (trde.strategy == "short" && ohlcvSymbol[i].l < trde.exitPrice && ohlcvSymbol[i].l < mfePrice) mfePrice = ohlcvSymbol[i].l

                }
                //console.log(" -> Price difference "+priceDifference)
                if (initEntryPrice != trde.exitPrice && priceDifference > 0) { //case where stop or exit price loss above entryprice
                    console.log("   ---> Iterating between exit price and up until price hits / equals entry price, and at the latest until market close")
                    let i = endIndex
                    let ohlcvSymbolPrice
                    trde.strategy == "long" ? ohlcvSymbolPrice = ohlcvSymbol[endIndex].h : ohlcvSymbolPrice = ohlcvSymbol[endIndex].l

                    //console.log(" -> endOfDayTimeIndex "+endOfDayTimeIndex)

                    //we iterate until the end of trading day OR until is equal to the exitTrade time (endTime) or when the price move above or below the initEntryPrice
                    /*console.log(" i "+i)
                    console.log(" endOfDayTimeIndex "+endOfDayTimeIndex)
                    console.log(" ohlcvSymbol[i] "+ JSON.stringify(ohlcvSymbol[i]))
                    console.log(" ohlcvSymbol[endOfDayTimeIndex] "+ JSON.stringify(ohlcvSymbol[endOfDayTimeIndex]))
                    console.log(" ohlcvSymbol[i].t / 1000 "+ohlcvSymbol[i].t / 1000)
                    console.log(" endTime / 1000 "+endTime / 1000)
                    console.log(' ohlcvSymbolPrice '+ohlcvSymbolPrice)
                    console.log(" initEntryPrice "+initEntryPrice)*/

                    while ((trde.strategy == "long" ? ohlcvSymbolPrice > initEntryPrice : ohlcvSymbolPrice < initEntryPrice) && i <= endOfDayTimeIndex /*&& ((ohlcvSymbol[i].t / 1000) <= ((endTime / 1000)))*/) {
                        trde.strategy == "long" ? ohlcvSymbolPrice = ohlcvSymbol[i].h : ohlcvSymbolPrice = ohlcvSymbol[i].l
                        //console.log("  -> Symbol Price " + ohlcvSymbolPrice + " @ "+useDateTimeFormat(ohlcvSymbol[i].t/1000)+", init price " + initEntryPrice + " and mfe price " + mfePrice)
                        if (trde.strategy == "long" && ohlcvSymbolPrice > initEntryPrice && ohlcvSymbolPrice > mfePrice) mfePrice = ohlcvSymbolPrice
                        if (trde.strategy == "short" && ohlcvSymbolPrice < initEntryPrice && ohlcvSymbolPrice < mfePrice) mfePrice = ohlcvSymbolPrice
                        i++

                    }
                }

                if (trde.strategy == "long" && mfePrice < initEntryPrice) mfePrice = initEntryPrice
                if (trde.strategy == "short" && mfePrice > initEntryPrice) mfePrice = initEntryPrice

                console.log("    ----> " + trde.strategy + " stratgy with entry at " + useDateTimeFormat(initEntryTime) + " @ " + initEntryPrice + " -> exit at " + useDateTimeFormat(trde.exitTime) + " @ " + trde.exitPrice + " and MFE price " + mfePrice)
                //if short, MFE price = if price is lower than MFE
                //if long, MFE = if price is higher than MFE




                //add excursion to temp2
                trde.excursions = {}
                trde.excursions.stopLoss = null
                trde.excursions.maePrice = null
                trde.excursions.mfePrice = mfePrice

                tempMfe.tradeId = trde.id
                tempMfe.dateUnix = tempExec.td
                tempMfe.mfePrice = mfePrice
                mfePrices.push(tempMfe)
            }
        } else {
            console.log("   ---> Cannot find symbol in market data provider")
        }
        resolve(mfePrices)
    })
}

async function getOpenPositionsParse(param99, param0) {
    return new Promise(async (resolve, reject) => {
        console.log("\nGETTING OPEN TRADES PARSE")
        //console.log(" param 99 " + param99)
        openPositionsParse.length = 0 // reinitialize, for API
        let parseObject
        let query
        if (param99 === "api") {
            let ParseNode = param0
            parseObject = ParseNode.Object.extend("trades");
            query = new ParseNode.Query(parseObject);
            query.equalTo("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
        } else {
            parseObject = Parse.Object.extend("trades");
            query = new Parse.Query(parseObject);
        }

        query.descending("dateUnix");
        query.equalTo("openPositions", true);
        const results = await query.find(param99 === "api" ? { useMasterKey: true } : undefined);
        /* Only this import's own accounts. These positions are matched against the
           incoming file and closed from it, so another account's open position
           pulled in here would be matched against trades that cannot contain it --
           and then closed, or left open forever. Empty means the incoming data
           carries no account labels at all (a broker without the column), where
           the old unscoped behaviour is still the right one. */
        const importAccounts = new Set()
        let firstExecTime = Infinity
        for (const day in executions) for (const e of (executions[day] || [])) {
            if (e && e.account) importAccounts.add(e.account)
            if (e && Number(e.execTime) < firstExecTime) firstExecTime = Number(e.execTime)
        }
        for (let i = 0; i < results.length; i++) {
            const object = results[i];
            //console.log("unix time "+ object.get('dateUnix'));
            object.get('trades').forEach(element => {
                if (element.openPosition) {
                    if (importAccounts.size && element.account && !importAccounts.has(element.account)) return
                    /* Opened inside this import's window: the import holds its opening
                       execution and rebuilds the position from it. Continuing the stored
                       copy as well would apply that opening twice, so the quantities
                       never balance and the closed position stays "open" at P&L 0. */
                    if (Number(element.entryTime) >= firstExecTime) return
                    openPositionsParse.push(element)
                }
            });

        }
        //console.log(" -> Open positions in Parse "+JSON.stringify(openPositionsParse))
        resolve()
    })
}

async function createTrades() {
    return new Promise(async (resolve, reject) => {
        console.log("\nCREATING TRADES")
        //spinnerLoadingPageText.value = "Creating trades"
        var b = _
            .chain(tempExecutions)
            .orderBy(["execTime"], ["asc"])
            // Include positionId so MT5 keeps each broker position as its own trade
            // (two overlapping same-symbol positions won't net into one). For brokers
            // that don't supply it, positionId is '' and grouping is unchanged.
            .groupBy(item => `"${item.symbol}+${item.type}+${item.strategy}+${item.td}+${item.positionId || ''}"`);

        let objectB = JSON.parse(JSON.stringify(b))
        //console.log("object b "+JSON.stringify(objectB))

        // We iterate through each symbol (key2)
        const keys2 = Object.keys(objectB);

        //console.log("keys 2 (symbols) " + JSON.stringify(keys2));
        var newIds = [] //array used for finding swing trades. Keep aside for later
        var temp2 = []
        /* A trade id is open time + symbol + type + side, so two positions opened
           in the same second on the same side (one click, two tickets) got the SAME
           id: the second one's close was applied to the first and it stayed "open"
           at P&L 0, or was dropped. The first position to claim an id keeps it --
           ids already stored, and the notes/tags that point at them, do not change --
           and a different position id that collides gets its position id appended. */
        const idOwner = new Map()   // base id -> position id that claimed it
        const tradeIdFor = (baseId, positionId) => {
            if (!positionId) return baseId
            const owner = idOwner.get(baseId)
            if (owner === undefined) { idOwner.set(baseId, positionId); return baseId }
            return owner === positionId ? baseId : baseId + "_" + positionId
        }

        mfePrices.length = 0 // reinitialize, for API
        openPositionsFile.length = 0 // reinitialize, for API

        /* A position opened and closed on different days lands in two execution
           groups (the group key includes td), so the closing group re-pushes the
           carried-over open position. It is already in temp2 when the opening leg
           came from this same import, and now that td is no longer rewritten to the
           closing day both copies share a td -- which would put two rows for one
           trade in the same day and inflate the trade count. The later
           `temp2.find(x => x.id == ... && x.td == ...)` mutates whichever copy it
           finds first, so keeping exactly one is both correct and sufficient.
           Positions carried over from a previous import (the Parse branch) are not
           in temp2 yet, so they still get pushed. */
        const pushOpenPositionOnce = (pos) => {
            if (!temp2.some((x) => x.id == pos.id && x.td == pos.td)) temp2.push(pos)
        }

        for (const key2 of keys2) {
            var tempExecs = objectB[key2]
            //Count number of wins and losses for later total number of wins and losses
            var newTrade = true
            var invertedLong = false
            var invertedShort = false
            var grossWinsCount = 0
            var netWinsCount = 0
            var grossLossCount = 0
            var netLossCount = 0
            var tradesCount = 0
            let temp7 = {}

            let initEntryTime
            let initEntryPrice
            let i
            let existingOpenPosition // common name given to existing open position found in Parse or locally
            console.log("\n ------ ITERATING SYMBOL " + key2 + " on " + useChartFormat(tempExecs[0].td) + " ------")
            for (let i = 0; i < tempExecs.length; i++) {
                let tempExec = tempExecs[i];

                //console.log("tempExec " + JSON.stringify(tempExec));
                //console.log("doing key "+key2)


                /**
                 * 1- Get all open positions from parse => getOpenPositionsParse()
                 * 2- Check if there is an existing position amongst all open positions in Parse (existingOpenPositionParse) or amongst all open position in current upload/fil (existingOpenPositionFile)
                 * 3- Now, if it's a new trade and there is an existing open position (in Parse or File), then we give it a common name, existingOpenPosition, and we make some td and id modifications
                 * 4- It newTrade == false, the we check if we're in a classical process, in which case trde is derived from temp2, else it's
                 **/

                
                /* Matching an execution to an already-open position.

                   Symbol + type + strategy alone is too loose for brokers that key
                   each position separately (MT5 supplies a position_id): every later
                   execution on the same symbol and side matches the FIRST open
                   position found, so one position left open acts as a magnet and
                   swallows every subsequent trade in that direction -- they merge
                   into it instead of becoming their own trades, and because the
                   quantities never balance it stays open and keeps absorbing. Seen
                   in practice: a single open long accumulated 65 executions while 32
                   real long trades disappeared from the journal (shorts, with no
                   stale open position, were unaffected).

                   So when the incoming execution carries a position id, require it to
                   match. A stored position with no id (imported before this was
                   tracked) is deliberately NOT matched -- it can't be proven to be
                   the same position, and treating it as different is what stops an
                   existing magnet from continuing to absorb. Brokers that supply no
                   position id at all fall back to the original loose match. */
                const matchesOpenPosition = (x) =>
                    x.symbol == tempExec.symbol && x.type == tempExec.type && x.strategy == tempExec.strategy
                    && (tempExec.positionId ? x.positionId == tempExec.positionId : true)

                /* Checking existing open position amongst open positions stored IN PARSE / DATABASE */
                const existingOpenPositionParseIndex = openPositionsParse.findIndex(matchesOpenPosition)

                /* Checking existing open position amongst open positions stored LOCALLT */
                const existingOpenPositionFileIndex = openPositionsFile.findIndex(matchesOpenPosition)

                //checking existing open positions array when importing file
                if (newTrade == true) {
                    //console.log("\n -> New trade for symbol " + key2 + " on " + useChartFormat(tempExec.td) + " at " + useTimeFormat(tempExec.execTime))
                    console.log(" -> New trade from " + useTimeFormat(tempExec.execTime))
                    existingOpenPosition = {}

                    if (existingOpenPositionParseIndex != -1) {
                        //console.log("  --> Open position already in Parse for symbol " + key2 + " on " + useChartFormat(tempExec.td) + " at " + useTimeFormat(tempExec.execTime))
                        console.log("  --> Open position already in Parse")
                        //existingOpenPosition = existingOpenPositionParse

                        // Keep the stored `td` -- the day the position was OPENED.
                        // It used to be replaced with the current execution's td, so
                        // a position held past midnight was filed under the day it
                        // closed. Anything carried overnight then landed on the wrong
                        // day in Daily/Calendar/Dashboard.
                        Object.keys(openPositionsParse[existingOpenPositionParseIndex]).forEach((key) => {
                            existingOpenPosition[key] = openPositionsParse[existingOpenPositionParseIndex][key]
                        })
                        // A stored twin may still carry the id it shared with its sibling.
                        existingOpenPosition.id = tradeIdFor(existingOpenPosition.id, existingOpenPosition.positionId)
                        currentTradeId = existingOpenPosition.id //here currentTradeId is at this state because we "jump" over newTrade as we are continuing an open / swing trade
                        pushOpenPositionOnce(existingOpenPosition)
                        newTrade = false

                        //const existingOpenPositionParseIndex = openPositionsParse.findIndex(x => x.symbol == tempExec.symbol)
                        //openPositionsParse.splice(existingOpenPositionParseIndex, 1)
                        //console.log(" Open positions "+JSON.stringify(openPositionsParse))
                        //console.log(" Open positions length "+openPositionsParse.length)
                    }
                    else if (existingOpenPositionFileIndex != -1) {
                        //console.log("  --> Open position already in current file for symbol " + key2 + " on " + useChartFormat(tempExec.td) + " at " + useTimeFormat(tempExec.execTime))
                        console.log("  --> Open position already in current file")
                        //console.log(" existingOpenPositionFileIndex "+existingOpenPositionFileIndex)
                        //console.log("openPositionsFile "+JSON.stringify(openPositionsFile[existingOpenPositionFileIndex]))
                
                        // Same as the Parse branch above: `td` stays the opening day.
                        Object.keys(openPositionsFile[existingOpenPositionFileIndex]).forEach((key) => {
                            //console.log(" key "+key)
                            existingOpenPosition[key] = openPositionsFile[existingOpenPositionFileIndex][key]
                        })
                        //existingOpenPosition = existingOpenPositionFile

                        //console.log(" -> existingOpenPosition "+JSON.stringify(existingOpenPosition))
                        existingOpenPosition.id = tradeIdFor(existingOpenPosition.id, existingOpenPosition.positionId)
                        currentTradeId = existingOpenPosition.id //here currentTradeId is at this state because we "jump" over newTrade as we are continuing an open / swing trade
                        pushOpenPositionOnce(existingOpenPosition)
                        newTrade = false

                        //const existingOpenPositionFileIndex = openPositionsFile.findIndex(x => x.symbol == tempExec.symbol)
                        
                        // Here we remove the existingOpenPosition from openPositionsFile because we have pushed it and "consumed" it in temp2
                        // we don'r remove / don't have the same logic above, for Parse, it's because openPositionsFile is a 'living' file that evolves but Parse is just you download and then you work with openPositionsFile
                        openPositionsFile.splice(existingOpenPositionFileIndex, 1)
                        
                        //console.log(" Open positions length "+openPositionsFile.length)
                        //console.log(" temp 2 "+JSON.stringify(temp2))
                    } else {
                        console.log("  --> No existing open position (in Parse nor in current file)")
                        existingOpenPosition = undefined
                    }

                }
                //console.log(" -> existingOpenPosition "+JSON.stringify(existingOpenPosition))

                if (newTrade == true) { //= new trade
                    //If qty buy != qty sell and new cycnle, we have an open position, that we push to open positions

                    openPosition = true
                    newTrade = false
                    var invertedLong = false
                    var invertedShort = false

                    /*******************
                     * Info 
                     *******************/
                    //console.log(" -> exec id "+tempExec.id)
                    //tempExecIds.push(tempExec.id)

                    temp7.id = tradeIdFor(tempExec.side == "B" || tempExec.side == "S" ? "t" + tempExec.execTime + "_" + tempExec.symbol + "_" + tempExec.type + "_B" : "t" + tempExec.execTime + "_" + tempExec.symbol  + "_" + tempExec.type + "_SS",
                        tempExec.positionId)
                    console.log("  --> ID " + temp7.id)
                    currentTradeId = temp7.id
                    temp7.account = tempExec.account;
                    temp7.broker = tempExec.broker
                    temp7.td = tempExec.td;
                    temp7.currency = tempExec.currency;
                    temp7.type = tempExec.type;
                    temp7.side = tempExec.side;
                    // Carry the broker's position id onto the trade. Without it a
                    // trade left open can't be told apart from any other open
                    // position on the same symbol/side when a later import looks
                    // for something to continue -- see the open-position lookup
                    // above, which needs this to avoid merging distinct positions.
                    temp7.positionId = tempExec.positionId || ""
                    if (tempExec.side == "B") {
                        temp7.strategy = "long"
                        //console.log("  --> Symbol " + key2 + " is bought and long")
                        temp7.buyQuantity = tempExec.quantity;
                        temp7.sellQuantity = 0
                    }
                    if (tempExec.side == "S") { //occasionnaly, Tradezero inverts trades and starts by accounting the sell even though it's a long possition
                        temp7.strategy = "long"
                        //console.log("Symbol " + key2 + " is sold and long")
                        console.log("  --> Symbol " + key2 + " is accounted as sell before buy on date " + useChartFormat(tempExec.td) + " at " + useTimeFormat(tempExec.execTime))
                        invertedLong = true
                        temp7.buyQuantity = 0
                        temp7.sellQuantity = tempExec.quantity;
                    }
                    if (tempExec.side == "SS") {
                        temp7.strategy = "short"
                        //console.log("  --> Symbol " + key2 + " is sold and short")
                        temp7.buyQuantity = 0
                        temp7.sellQuantity = tempExec.quantity;
                    }
                    if (tempExec.side == "BC") { //occasionnaly, Tradezero invertes trades
                        temp7.strategy = "short"
                        console.log("  --> Symbol " + key2 + " is accounted as buy cover before short sell on date " + useChartFormat(tempExec.td) + " at " + useTimeFormat(tempExec.execTime))
                        invertedShort = true
                        temp7.buyQuantity = tempExec.quantity;
                        temp7.sellQuantity = 0
                    }
                    temp7.symbol = tempExec.symbol;
                    temp7.symbolOriginal = tempExec.symbolOriginal;
                    temp7.entryTime = tempExec.execTime;
                    initEntryTime = tempExec.execTime
                    temp7.exitTime = 0
                    temp7.entryPrice = tempExec.price
                    initEntryPrice = tempExec.price
                    temp7.exitPrice = 0
                    /*if (temp7.entryTime >= startTimeUnix.value) {
                        temp7.videoStart = temp7.entryTime - startTimeUnix.value
                    }*/

                    /*******************
                     * Commissions and fees
                     *******************/
                    temp7.commissionOpen = tempExec.commission;
                    temp7.commission = 0
                    temp7.secOpen = tempExec.sec;
                    temp7.sec = 0
                    temp7.tafOpen = tempExec.taf;
                    temp7.taf = 0
                    temp7.nsccOpen = tempExec.nscc;
                    temp7.nscc = 0
                    temp7.nasdaqOpen = tempExec.nasdaq;
                    temp7.nasdaq = 0
                    temp7.ecnRemoveOpen = tempExec.ecnRemove;
                    temp7.ecnRemove = 0
                    temp7.ecnAddOpen = tempExec.ecnAdd;
                    temp7.ecnAdd = 0

                    temp7.clrBroker = tempExec.clrBroker;
                    temp7.liq = tempExec.liq;

                    /*******************
                     * Gross proceeds and P&L
                     *******************/
                    temp7.grossEntryProceedsOpen = tempExec.grossProceeds;
                    temp7.grossEntryProceeds = 0
                    temp7.grossExitProceedsOpen = 0
                    temp7.grossExitProceeds = 0
                    temp7.grossProceedsOpen = tempExec.grossProceeds;
                    temp7.grossProceeds = 0
                    temp7.grossWins = 0 //Winning proceeds
                    temp7.grossLoss = 0 //Loosing proceeds
                    temp7.grossSharePL = 0 //Proceeds per share traded
                    temp7.grossSharePLWins = 0 //Wins among proceeds per share
                    temp7.grossSharePLLoss = 0 //Losses among proceeds per share
                    temp7.grossStatus = null

                    /*******************
                     * Net proceeds and P&L
                     *******************/
                    temp7.netEntryProceedsOpen = tempExec.netProceeds;
                    temp7.netEntryProceeds = 0
                    temp7.netExitProceedsOpen = 0
                    temp7.netExitProceeds = 0
                    temp7.netProceedsOpen = tempExec.netProceeds;
                    temp7.netProceeds = 0
                    temp7.netWins = 0
                    temp7.netLoss = 0
                    temp7.netSharePL = 0 //Less important metric than gross because fees are notre a percentage this gives.value strange results. Beside, we don't use it afterwards. But I keep it for the sake of homogeneity
                    temp7.netSharePLWins = 0
                    temp7.netSharePLLoss = 0
                    temp7.netStatus = null

                    /*******************
                     * Counts
                     *******************/
                    temp7.executionsCount = 1 //We create a count that will then be summed during the symbol blotter
                    temp7.tradesCount = 0
                    temp7.grossWinsQuantity = 0
                    temp7.grossLossQuantity = 0
                    temp7.grossWinsCount = 0
                    temp7.grossLossCount = 0
                    temp7.netWinsQuantity = 0
                    temp7.netLossQuantity = 0
                    temp7.netWinsCount = 0
                    temp7.netLossCount = 0

                    /*******************
                     * Other
                     *******************/
                    temp7.note = tempExec.note
                    temp7.executions = []
                    temp7
                        .executions
                        .push(tempExec.id)
                    temp7.openPosition = true
                    let exec = executions[tempExec.td].find(x => x.id == tempExec.id)
                    exec.trade = temp7.id;

                    console.log("  --> buy quantity " + temp7.buyQuantity + " and sell quantity " + temp7.sellQuantity)
                    console.log("  --> grossProceeds " + temp7.grossProceedsOpen + " and netProceeds " + temp7.netProceedsOpen)

                    temp2.push(temp7)
                    //console.log(" temp2 "+JSON.stringify(temp2))

                    //we push to openPositionsFile
                    //console.log("openPositionsFile "+JSON.stringify(openPositionsFile))
                    openPositionsFile.push(temp7)
                    //console.log("openPositionsFile after "+JSON.stringify(openPositionsFile))

                } else if (newTrade == false) { //= concatenating trade
                    console.log("  --> Concatenating trade from " + useTimeFormat(tempExec.execTime))

                    let trde
                    if (existingOpenPosition != undefined) {
                        //console.log("  --> Getting trd from existing open position")
                        trde = temp2.find(x => x.id == existingOpenPosition.id && x.td == existingOpenPosition.td)

                    } else {
                        //console.log("  --> Getting trd from temp7")
                        trde = temp2.find(x => x.id == temp7.id)
                    }

                    //console.log("trde " + JSON.stringify(trde))

                    //console.log(" -> exec id "+tempExec.id)
                    //tempExecIds.push(tempExec.id)
                    //console.log(" -> temp2 concat is " + JSON.stringify(temp2))
                    //console.log(" trd sell quantity "+trde.sellQuantity)
                    if (trde.strategy == "long") {
                        //console.log(" -> Strategy is long and "+invertedLong+" for symbol "+tempExec.symbol)
                        if (!invertedLong) {
                            if (tempExec.side == trde.side) { // adding to position
                                trde.buyQuantity = useDecimalsArithmetic(trde.buyQuantity, tempExec.quantity)
                                //console.log(" -> quantity is "+trde.buyQuantity)
                            } else { // clearing/closing position
                                trde.sellQuantity = useDecimalsArithmetic(trde.sellQuantity, tempExec.quantity)
                                //console.log(" -> quantity is "+trde.buyQuantity)
                            }
                        } else {
                            if (tempExec.side == trde.side) { // adding to position
                                trde.sellQuantity = useDecimalsArithmetic(trde.sellQuantity, tempExec.quantity)
                            } else { // clearing/closing position
                                trde.buyQuantity = useDecimalsArithmetic(trde.buyQuantity, tempExec.quantity)
                            }
                        }
                    }

                    if (trde.strategy == "short") {
                        //console.log(" -> Strategy is short and "+invertedShort+" for symbol "+tempExec.symbol)
                        if (!invertedShort) {
                            if (tempExec.side == trde.side) { // adding to position
                                trde.sellQuantity = useDecimalsArithmetic(trde.sellQuantity, tempExec.quantity)
                            } else { // clearing/closing position
                                trde.buyQuantity = useDecimalsArithmetic(trde.buyQuantity, tempExec.quantity)
                            }
                        } else {
                            if (tempExec.side == trde.side) { // adding to position
                                trde.buyQuantity = useDecimalsArithmetic(trde.buyQuantity, tempExec.quantity)
                            } else { // clearing/closing position
                                trde.sellQuantity = useDecimalsArithmetic(trde.sellQuantity, tempExec.quantity)
                            }
                        }
                    }

                    trde.commissionOpen = trde.commissionOpen + tempExec.commission;
                    trde.secOpen = trde.secOpen + tempExec.sec;
                    trde.tafOpen = trde.tafOpen + tempExec.taf;
                    trde.nsccOpen = trde.nsccOpen + tempExec.nscc;
                    trde.nasdaqOpen = trde.nasdaqOpen + tempExec.nasdaq;

                    trde.grossExitProceedsOpen = trde.grossExitProceedsOpen + tempExec.grossProceeds
                    trde.grossProceedsOpen = trde.grossProceedsOpen + tempExec.grossProceeds

                    trde.netExitProceedsOpen = trde.netExitProceedsOpen + tempExec.netProceeds
                    trde.netProceedsOpen = trde.netProceedsOpen + tempExec.netProceeds
                    trde
                        .executions
                        .push(tempExec.id)

                    //here we do += because this is.value trades so here when we are concatenating, we need to add +1 to the execution count. ANother option would be to calculate the number of executions but we would need to rely on the executions list. Too complicated.
                    trde.executionsCount += 1

                    let exec = executions[tempExec.td].find(x => x.id == tempExec.id)
                    exec.trade = trde.id;

                    console.log("  --> buy quantity " + trde.buyQuantity + " and sell quantity " + trde.sellQuantity)
                    console.log("  --> grossProceeds " + trde.grossProceedsOpen + " and netProceeds " + trde.netProceedsOpen)
                    //trde = temp2.find(x => x.id == trde.id)

                    /* 
                    * Update openPositionsFile. First remove existing trade json. Then, if buy qty != sell qty then push updated json 
                    */
                    let openPositionIndex = -1
                    if (openPositionsFile.length > 0) openPositionIndex = openPositionsFile.findIndex(x => x.id == trde.id)
                    if (openPositionIndex != -1) openPositionsFile.splice(openPositionIndex, 1)

                    /*******************
                     * If Buy Qty = Sell Qty
                     *******************/
                    if (trde.buyQuantity == trde.sellQuantity) { //When buy and sell quantities are equal means position is closed
                        //console.log("trde " + JSON.stringify(trde))
                        //console.log(" tempExec "+JSON.stringify(tempExec))
                        trde.exitPrice = tempExec.price;
                        trde.exitTime = tempExec.execTime;
                        // The day the trade CLOSED, in the trader's timezone. Used to
                        // bucket closed trades by their close date so Calendar / Dashboard
                        // / History all show realized P&L on the day money actually moved
                        // rather than the day the position was opened. Open positions keep
                        // td (the opening day) so they appear on the day they were entered.
                        trde.closeTd = dayjs.unix(tempExec.execTime).tz(timeZoneTrade.value).startOf('day').unix()
                        /*if (trde.exitTime >= startTimeUnix.value) {
                            trde.videoEnd = trde.exitTime - startTimeUnix.value
                        }*/

                        /*********************** 
                        * MOVING FROM OPEN TO CLOSED
                       ************************/
                        trde.commission = trde.commissionOpen
                        trde.commissionOpen = 0
                        trde.sec = trde.secOpen
                        trde.secOpen = 0
                        trde.taf = trde.tafOpen
                        trde.tafOpen = 0
                        trde.nscc = trde.nsccOpen
                        trde.nsccOpen = 0
                        trde.nasdaq = trde.nasdaqOpen
                        trde.nasdaqOpen = 0

                        trde.grossEntryProceeds = trde.grossEntryProceedsOpen
                        trde.grossEntryProceedsOpen = 0
                        trde.grossExitProceeds = trde.grossExitProceedsOpen
                        trde.grossExitProceedsOpen = 0
                        trde.grossProceeds = trde.grossProceedsOpen
                        trde.grossProceedsOpen = 0

                        trde.netEntryProceeds = trde.netEntryProceedsOpen
                        trde.netEntryProceedsOpen = 0
                        trde.netExitProceeds = trde.netExitProceedsOpen
                        trde.netExitProceedsOpen = 0
                        trde.netProceeds = trde.netProceedsOpen
                        trde.netProceedsOpen = 0

                        /* */

                        trde.grossSharePL = trde.grossProceeds / (trde.buyQuantity) //P&L per share is in reality "per share bought (if long)". So, when trade is closed, we take the total quantity and divide by 2

                        trde.grossSharePL >= 0 ? trde.grossSharePLWins = trde.grossSharePL : trde.grossSharePLLoss = trde.grossSharePL


                        if (trde.grossProceeds >= 0) {
                            trde.grossStatus = "win"
                            trde.grossWinsQuantity = trde.buyQuantity
                            trde.grossWins = trde.grossProceeds
                            grossWinsCount = 1
                            grossLossCount = 0
                        } else {
                            trde.grossStatus = "loss"
                            trde.grossLossQuantity = trde.buyQuantity
                            trde.grossLoss = trde.grossProceeds
                            grossLossCount = 1
                            grossWinsCount = 0
                        }

                        trde.netSharePL = trde.netProceeds / (trde.buyQuantity)
                        trde.netSharePL >= 0 ? trde.netSharePLWins = trde.netSharePL : trde.netSharePLLoss = trde.netSharePL

                        if (trde.netProceeds >= 0) {
                            trde.netStatus = "win"
                            trde.netWinsQuantity = trde.buyQuantity
                            trde.netWins = trde.netProceeds
                            netWinsCount = 1
                            netLossCount = 0
                        } else {
                            trde.netStatus = "loss"
                            trde.netLossQuantity = trde.buyQuantity
                            trde.netLoss = trde.netProceeds
                            netLossCount = 1
                            netWinsCount = 0
                        }

                        tradesCount = 1
                        trde.grossWinsCount = grossWinsCount
                        trde.netWinsCount = netWinsCount
                        trde.grossLossCount = grossLossCount
                        trde.netLossCount = netLossCount
                        trde.tradesCount = tradesCount



                        /*****
                         * GETTING MFE PRICE
                         *****/

                        if (uploadMfePrices.value && ohlcv.findIndex(f => f.symbol == tempExec.symbol) != -1) {
                            await useGetMFEPrices(tempExec, initEntryTime, initEntryPrice, trde)
                        } // End MFE prices
                        /*****
                         * END GETTING MFE PRICE
                         *****/

                        trde.openPosition = false

                        //Updating exit time in parse open positions. Close position is update later
                        if (openPositionsParse.length > 0) {
                            for (let index = 0; index < openPositionsParse.length; index++) {
                                const element = openPositionsParse[index];
                                if (element.symbol == trde.symbol && element.type == trde.type) {
                                    element.exitTime = tempExec.execTime;
                                }

                            }
                        }

                        //Updating exit time and closing position in existing file
                        for (let index = 0; index < temp2.length; index++) {
                            const element = temp2[index]
                            if (element.id == trde.id) {
                                element.exitTime = tempExec.execTime;
                                element.openPosition = false
                            }
                        }

                        //console.log("trde " + JSON.stringify(trde))

                        //check if other trades open of same id in 

                        newTrade = true
                        temp7 = {} // I need to reinitiate temp7 here or else when more than one trade per symbol it was adding up
                        //console.log("temp2 is " + JSON.stringify(temp2))
                        //console.log(" -> trade concat finished")
                        //console.log(tradesCount+" trades for symbol "+key2)

                        console.log("   ---> Position CLOSED")
                        openPosition = false

                    } else {
                        openPositionsFile.push(trde)
                        console.log("   ---> Position OPEN")
                        /*if ((i + 1) == tempExecs.length) {
                            console.log("   ---> Position OPEN")
                            //console.log("   ---> tempExecs " + JSON.stringify(tempExecs))
                        }*/

                    }
                } else {
                    console.log("nothing for key " + key2)
                }

                //console.log("New trade status of symbol "+key2+" is "+newTrade+". the JSON is "+JSON.stringify(temp7))
            }

        }
        //console.log(" -> Open positionsFile " + JSON.stringify(openPositionsFile))
        //console.log(" -> Open positions in Parse "+JSON.stringify(openPositionsParse))
        //console.log("temp2 " + JSON.stringify(temp2))
        // Group closed trades by their CLOSE day (closeTd) so the P&L appears on
        // the day the position was realized.  Open positions have no closeTd yet,
        // so they stay grouped under their opening day (td) — they will be moved
        // to the correct close-day bucket when a future sync closes them.
        var c = _
            .chain(temp2)
            .orderBy(["entryTime"], ["asc"])
            .groupBy(x => x.openPosition ? x.td : x.closeTd);
        //console.log(" -> Trades " + JSON.stringify(c))
        for (let key in trades) delete trades[key]
        Object.assign(trades, JSON.parse(JSON.stringify(c)))
        //console.log("Trades C " + JSON.stringify(trades))
        //console.log('executions ' + JSON.stringify(executions))
        resolve()
    })
}

export const useUpdateMfePrices = async(param99, param0, param2) => {
    return new Promise(async (resolve, reject) => {
        console.log("  --> Updating excursion DB with MFE price")
        //spinnerLoadingPageText.value = "Updating MFE prices in excursions"
        //console.log(" MFE Prices " + JSON.stringify(mfePrices))
        for (let index = 0; index < mfePrices.length; index++) {
            const element = mfePrices[index];
            let parseObject
            let object
            if (param99 === "api") {
                let ParseNode = param0
                parseObject = ParseNode.Object.extend("excursions");
                object = new parseObject();
                object.set("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
            } else {
                parseObject = Parse.Object.extend("excursions");
                object = new parseObject();
                object.set("user", Parse.User.current())

            }
            object.set("mfePrice", element.mfePrice)
            object.set("dateUnix", element.dateUnix)
            object.set("tradeId", element.tradeId)
            if (param99 === "api") {
                let ParseNode = param0
                const ACL = new ParseNode.ACL();
                ACL.setReadAccess(currentUser.value.objectId, true);
                ACL.setWriteAccess(currentUser.value.objectId, true);
                object.setACL(ACL);
            } else {
                object.setACL(new Parse.ACL(Parse.User.current()));
            }
            object.save(param99 === "api" ? { useMasterKey: true } : undefined)
                .then(async (object) => {
                    console.log(' -> Added new excursion with id ' + object.id)
                    //spinnerSetupsText.value = "Added new setup"
                    tradeId.value = tradeExcursionId.value // we need to do this if.value I want to manipulate the current modal straight away, like for example delete after saving. WHen You push next or back, tradeId is set back to null

                    if (index == (mfePrices.length - 1)) {
                        resolve()
                    }
                }, (error) => {
                    console.log('Failed to create new object, with error code: ' + error.message);
                    reject()
                })

        }
    })
}

async function filterExisting(param) {
    return new Promise(async (resolve, reject) => {
        console.log("\nFILTERING EXISTING")
        //spinnerLoadingPageText.value = "Filtering existing"
        // We can only filter at this point.value because trades depend on executions. So, once trades are created, we can filter out existing trades

        //await getExistingTradesArray.value(param) => Here, I no longer call it here but on page load, so it's quicker to load

        //console.log("existing array "+JSON.stringify(existingTradesArray)+" and count "+existingTradesArray.length)
        /* I have to rename and make specific caser for existingTradesArray => existingCashJournalsArray
        
        if (param == "cashJournals") {
            existingTradesArray.forEach(element => {
                if (cashJournals.value.hasOwnProperty(element)) {
                    console.log("date exists " + element)
                    existingImports.push(element)
                }
            });
            cashJournals.value = _.omit(cashJournals.value, existingTradesArray)
            console.log("cashJournal " + JSON.stringify(cashJournals.value))
        } */

        if (param == "trades") {
            /* A date counts as already imported only for the account that
               imported it. Dropping it for every account meant the second
               account's statement for a shared trading day vanished silently,
               logged as "Already imported date".
               
               Since trades are now bucketed by CLOSE date, `existingTradesArray`
               holds close-day dateUnix values. We check against `trades` (the
               close-day map) rather than `executions` (which is still keyed by
               entry day) so the dedup comparison is consistent. */
            const alreadyImported = existingTradesArray.filter((day) => {
                if (!trades.hasOwnProperty(day)) return false
                const stored = existingDayAccounts.get(day) || existingDayAccounts.get(Number(day))
                const incoming = accountOfDay(day)
                // No account on either side: the pre-split behaviour, date alone.
                if (!stored || !incoming) return true
                return stored.has(incoming) || stored.has('')
            })
            alreadyImported.forEach((day) => {
                console.log(" -> Already imported date " + day + " for " + (accountOfDay(day) || "this account"))
                existingImports.push(day)
            });

            // alreadyImported keys are closeTd (close-day) values. `trades` is
            // keyed by closeTd, but `executions` is keyed by td (entry day).
            // Drop trades for already-imported close days, then also drop any
            // execution entry-days that have no remaining trades to upload.
            let tempTrades = _.omit(trades, alreadyImported)
            for (let key in trades) delete trades[key]
            Object.assign(trades, tempTrades)

            // Remove execution-day buckets whose trades were all dropped above:
            // any td that no longer appears in any surviving trade can be omitted.
            const survivingTds = new Set(Object.values(trades).flat().map(t => t.td))
            const execKeysToRemove = Object.keys(executions).filter(k => !survivingTds.has(Number(k)) && !survivingTds.has(k))
            let tempExecutions = _.omit(executions, execKeysToRemove)
            for (let key in executions) delete executions[key]
            Object.assign(executions, tempExecutions)
        }
        resolve()
    })
}

export async function useCreateBlotter(param) {
    return new Promise(async (resolve, reject) => {
        console.log("\nCREATING BLOTTER BY SYMBOL")
        //spinnerLoadingPageText.value = "Creating blotter"
        //based on trades
        let objectZ
        if (param) { // case when creating blotter for filteredTrades
            //console.log("param " + param)
            let temp = _
                .chain(filteredTradesTrades)
                .orderBy(["entryTime"], ["asc"])
                // Mirror the createTrades grouping: closed trades go into their
                // close-day bucket; open positions stay in their opening-day bucket.
                .groupBy(x => x.openPosition ? x.td : (x.closeTd || x.td))
            objectZ = JSON.parse(JSON.stringify(temp))
            //console.log(" temp "+JSON.stringify(temp))
        } else {
            objectZ = trades
            //console.log(" this trades "+JSON.stringify(trades))
        }

        const keys9 = Object.keys(objectZ);
        var temp10 = {}
        for (const key9 of keys9) {
            //console.log(" Key9 "+key9)
            temp10[key9] = {}
            var tempExecs = objectZ[key9]
            //console.log("tempExecs9 " + JSON.stringify(tempExecs));
            var z = _
                .chain(tempExecs)
                .orderBy(["entryTime"], ["asc"])
                .groupBy("symbol")
            let objectY = JSON.parse(JSON.stringify(z))
            //console.log("objectY "+JSON.stringify(objectY))
            const keys10 = Object.keys(objectY);
            for (const key10 of keys10) {
                //console.log("key 10 " + key10)
                //console.log("z "+JSON.stringify(z))
                var tempExecs = objectY[key10]
                //console.log("tempExecs " + JSON.stringify(tempExecs));
                temp10[key9][key10] = {};

                /*******************
                 * Info
                 *******************/
                var sumBuyQuantity = 0
                var sumSellQuantity = 0

                /*******************
                 * Commissions and fees
                 *******************/
                var sumCommission = 0
                var sumSec = 0
                var sumTaf = 0
                var sumNscc = 0
                var sumNasdaq = 0
                var sumOtherCommission = 0
                var sumFees = 0

                /*******************
                 * Gross proceeds and P&L
                 *******************/
                var sumGrossProceeds = 0
                var sumGrossWins = 0
                var sumGrossLoss = 0
                var sumGrossSharePL = 0 //On a trade level, it's Proceeds per share traded. But as we blotter and create global P&L, it is a cumulative number (like proceeds). This way.value we can calculate estimations. If we need and average per share, it's a different calculation
                var sumGrossSharePLWins = 0
                var sumGrossSharePLLoss = 0
                var highGrossSharePLWin = 0
                var highGrossSharePLLoss = 0


                /*******************
                 * Net proceeds and P&L
                 *******************/
                var sumNetProceeds = 0
                var sumNetWins = 0
                var sumNetLoss = 0
                var sumNetSharePL = 0
                var sumNetSharePLWins = 0
                var sumNetSharePLLoss = 0
                var highNetSharePLWin = 0
                var highNetSharePLLoss = 0

                /*******************
                 * Counts
                 *******************/
                var sumExecutions = 0
                var sumTrades = 0
                var sumGrossWinsQuantity = 0
                var sumGrossLossQuantity = 0
                var sumGrossWinsCount = 0
                var sumGrossLossCount = 0
                var sumNetWinsQuantity = 0
                var sumNetLossQuantity = 0
                var sumNetWinsCount = 0
                var sumNetLossCount = 0



                tempExecs.forEach(element => {
                    sumBuyQuantity += element.buyQuantity
                    sumSellQuantity += element.sellQuantity
                    sumCommission += element.commission
                    sumSec += element.sec
                    sumTaf += element.taf
                    sumNscc += element.nscc
                    sumNasdaq += element.nasdaq
                    sumOtherCommission += element.sec + element.taf + element.nscc + element.nasdaq
                    sumFees += element.commission + element.sec + element.taf + element.nscc + element.nasdaq

                    sumGrossProceeds += element.grossProceeds
                    sumGrossWins += element.grossWins
                    sumGrossLoss += element.grossLoss
                    sumGrossSharePL += element.grossSharePL
                    sumGrossSharePLWins += element.grossSharePLWins
                    sumGrossSharePLLoss += element.grossSharePLLoss
                    if (element.grossSharePL >= 0) {
                        if (element.grossSharePL > highGrossSharePLWin) {
                            highGrossSharePLWin = element.grossSharePL
                        }
                    }
                    if (element.grossSharePL < 0) {
                        if (element.grossSharePL < highGrossSharePLLoss) {
                            highGrossSharePLLoss = element.grossSharePL
                        }

                    }

                    sumNetProceeds += element.netProceeds
                    sumNetWins += element.netWins
                    sumNetLoss += element.netLoss
                    sumNetSharePL += element.netSharePL
                    sumNetSharePLWins += element.netSharePLWins
                    sumNetSharePLLoss += element.netSharePLLoss
                    if (element.netSharePL >= 0) {
                        if (element.netSharePL > highNetSharePLWin) {
                            highNetSharePLWin = element.netSharePL
                        }

                    }
                    if (element.netSharePL < 0) {
                        if (element.netSharePL < highNetSharePLLoss) {
                            highNetSharePLLoss = element.netSharePL
                        }

                    }

                    sumExecutions += element.executionsCount
                    sumGrossWinsQuantity += element.grossWinsQuantity
                    sumGrossLossQuantity += element.grossLossQuantity
                    sumGrossWinsCount += element.grossWinsCount

                    sumNetWinsQuantity += element.netWinsQuantity
                    sumNetLossQuantity += element.netLossQuantity
                    sumNetWinsCount += element.netWinsCount
                    sumGrossLossCount += element.grossLossCount
                    sumNetLossCount += element.netLossCount
                    sumTrades += element.tradesCount

                })

                /*******************
                 * Info
                 *******************/
                temp10[key9][key10].symbol = key10;
                temp10[key9][key10].type = tempExecs[0].type;
                temp10[key9][key10].buyQuantity = sumBuyQuantity
                temp10[key9][key10].sellQuantity = sumSellQuantity

                /*******************
                 * Commissions and fees
                 *******************/
                temp10[key9][key10].commission = sumCommission;
                temp10[key9][key10].sec = sumSec
                temp10[key9][key10].taf = sumTaf
                temp10[key9][key10].nscc = sumNscc
                temp10[key9][key10].nasdaq = sumNasdaq
                temp10[key9][key10].otherCommission = sumOtherCommission;
                temp10[key9][key10].fees = sumFees;

                /*******************
                 * Gross proceeds and P&L
                 *******************/
                temp10[key9][key10].grossProceeds = sumGrossProceeds;
                temp10[key9][key10].grossWins = sumGrossWins;
                temp10[key9][key10].grossLoss = sumGrossLoss;
                temp10[key9][key10].grossSharePL = sumGrossSharePL
                //temp10[key9][key10].grossSharePL = sumGrossProceeds / sumBuyQuantity

                /*sumGrossWinsQuantity == 0 ? temp10[key9][key10].grossSharePLWins = 0 : temp10[key9][key10].grossSharePLWins = sumGrossWins / sumGrossWinsQuantity
                sumGrossLossQuantity == 0 ? temp10[key9][key10].grossSharePLLoss = 0 : temp10[key9][key10].grossSharePLLoss = sumGrossLoss / sumGrossLossQuantity*/
                temp10[key9][key10].grossSharePLWins = sumGrossSharePLWins
                temp10[key9][key10].grossSharePLLoss = sumGrossSharePLLoss
                temp10[key9][key10].highGrossSharePLWin = highGrossSharePLWin;
                temp10[key9][key10].highGrossSharePLLoss = highGrossSharePLLoss;

                /*******************
                 * Net proceeds and P&L
                 *******************/
                temp10[key9][key10].netProceeds = sumNetProceeds;
                temp10[key9][key10].netWins = sumNetWins;
                temp10[key9][key10].netLoss = sumNetLoss;
                temp10[key9][key10].netSharePL = sumNetSharePL
                //temp10[key9][key10].netSharePL = sumNetProceeds / sumBuyQuantity

                /*sumNetWinsQuantity == 0 ? temp10[key9][key10].netSharePLWins = 0 : temp10[key9][key10].netSharePLWins = sumNetWins / sumNetWinsQuantity
                sumNetLossQuantity == 0 ? temp10[key9][key10].netSharePLLoss = 0 : temp10[key9][key10].netSharePLLoss = sumNetLoss / sumNetLossQuantity*/
                temp10[key9][key10].netSharePLWins = sumNetSharePLWins
                temp10[key9][key10].netSharePLLoss = sumNetSharePLLoss
                temp10[key9][key10].highNetSharePLWin = highNetSharePLWin;
                temp10[key9][key10].highNetSharePLLoss = highNetSharePLLoss;

                /*******************
                 * Counts
                 *******************/
                temp10[key9][key10].executions = sumExecutions;
                temp10[key9][key10].trades = sumTrades;

                temp10[key9][key10].grossWinsQuantity = sumGrossWinsQuantity;
                temp10[key9][key10].grossLossQuantity = sumGrossLossQuantity;
                temp10[key9][key10].grossWinsCount = sumGrossWinsCount;
                temp10[key9][key10].grossLossCount = sumGrossLossCount;

                temp10[key9][key10].netWinsQuantity = sumNetWinsQuantity;
                temp10[key9][key10].netLossQuantity = sumNetLossQuantity;
                temp10[key9][key10].netWinsCount = sumNetWinsCount;
                temp10[key9][key10].netLossCount = sumNetLossCount;

            }

        }
        for (let key in blotter) delete blotter[key]
        Object.assign(blotter, temp10)
        //console.log(" -> BLOTTER " + JSON.stringify(blotter))
        resolve()
    })
}

export async function useCreatePnL() {
    return new Promise(async (resolve, reject) => {
        console.log("\nCREATING P&L")
        //spinnerLoadingPageText.value = "Creating P&L"
        //based on blotter
        let objectQ = blotter
        const keys7 = Object.keys(objectQ);
        var temp9 = {}

        for (const key7 of keys7) {
            //console.log(" key 7 "+key7)
            temp9[key7] = {};
            var tempExecs = objectQ[key7]
            //console.log("temp p&l " + JSON.stringify(tempExecs));
            var sumBuyQuantity = 0
            var sumSellQuantity = 0

            var sumCommission = 0
            var sumSec = 0
            var sumTaf = 0
            var sumNscc = 0
            var sumNasdaq = 0
            var sumOtherCommission = 0
            var sumFees = 0

            var sumGrossProceeds = 0
            var sumGrossWins = 0
            var sumGrossLoss = 0
            var sumGrossSharePL = 0
            var sumGrossSharePLWins = 0
            var sumGrossSharePLLoss = 0
            var highGrossSharePLWin = 0
            var highGrossSharePLLoss = 0

            var sumNetProceeds = 0
            var sumNetWins = 0
            var sumNetLoss = 0
            var sumNetSharePL = 0
            var sumNetSharePLWins = 0
            var sumNetSharePLLoss = 0
            var highNetSharePLWin = 0
            var highNetSharePLLoss = 0

            var sumExecutions = 0
            var sumTrades = 0

            var sumGrossWinsQuantity = 0
            var sumGrossLossQuantity = 0
            var sumGrossWinsCount = 0
            var sumGrossLossCount = 0

            var sumNetWinsQuantity = 0
            var sumNetLossQuantity = 0
            var sumNetWinsCount = 0
            var sumNetLossCount = 0


            const keys8 = Object.keys(tempExecs);
            for (const key8 of keys8) {
                //console.log("key 8 "+key8)
                sumBuyQuantity += tempExecs[key8].buyQuantity
                sumSellQuantity += tempExecs[key8].sellQuantity

                sumCommission += tempExecs[key8].commission
                sumSec += tempExecs[key8].sec
                sumTaf += tempExecs[key8].taf
                sumNscc += tempExecs[key8].nscc
                sumNasdaq += tempExecs[key8].nasdaq
                sumOtherCommission += tempExecs[key8].otherCommission
                sumFees += tempExecs[key8].fees

                sumGrossProceeds += tempExecs[key8].grossProceeds
                sumGrossWins += tempExecs[key8].grossWins
                sumGrossLoss += tempExecs[key8].grossLoss
                sumGrossSharePL += tempExecs[key8].grossSharePL
                sumGrossSharePLWins += tempExecs[key8].grossSharePLWins
                sumGrossSharePLLoss += tempExecs[key8].grossSharePLLoss
                if (tempExecs[key8].highGrossSharePLWin >= highGrossSharePLWin) {
                    highGrossSharePLWin = tempExecs[key8].highGrossSharePLWin
                }
                if (tempExecs[key8].highGrossSharePLLoss < highGrossSharePLLoss) {
                    highGrossSharePLLoss = tempExecs[key8].highGrossSharePLLoss
                }

                sumNetProceeds += tempExecs[key8].netProceeds
                sumNetWins += tempExecs[key8].netWins
                sumNetLoss += tempExecs[key8].netLoss
                sumNetSharePL += tempExecs[key8].netSharePL
                sumNetSharePLWins += tempExecs[key8].netSharePLWins
                sumNetSharePLLoss += tempExecs[key8].netSharePLLoss
                if (tempExecs[key8].highNetSharePLWin >= highNetSharePLWin) {
                    highNetSharePLWin = tempExecs[key8].highNetSharePLWin
                }

                if (tempExecs[key8].highNetSharePLLoss < highNetSharePLLoss) {
                    highNetSharePLLoss = tempExecs[key8].highNetSharePLLoss
                }

                sumExecutions += tempExecs[key8].executions
                sumTrades += tempExecs[key8].trades

                sumGrossWinsQuantity += tempExecs[key8].grossWinsQuantity
                sumGrossLossQuantity += tempExecs[key8].grossLossQuantity
                sumGrossWinsCount += tempExecs[key8].grossWinsCount
                sumGrossLossCount += tempExecs[key8].grossLossCount

                sumNetWinsQuantity += tempExecs[key8].netWinsQuantity
                sumNetLossQuantity += tempExecs[key8].netLossQuantity
                sumNetWinsCount += tempExecs[key8].netWinsCount
                sumNetLossCount += tempExecs[key8].netLossCount


            }
            /*******************
             * Info
             *******************/
            temp9[key7].buyQuantity = sumBuyQuantity;
            temp9[key7].sellQuantity = sumSellQuantity;

            /*******************
             * Commissions and fees
             *******************/
            temp9[key7].commission = sumCommission;
            temp9[key7].sec = sumSec
            temp9[key7].taf = sumTaf
            temp9[key7].nscc = sumNscc
            temp9[key7].nasdaq = sumNasdaq
            temp9[key7].otherCommission = sumOtherCommission;
            temp9[key7].fees = sumFees;

            /*******************
             * Gross proceeds and P&L
             *******************/
            temp9[key7].grossProceeds = sumGrossProceeds;
            temp9[key7].grossWins = sumGrossWins;
            temp9[key7].grossLoss = sumGrossLoss;
            temp9[key7].grossSharePL = sumGrossSharePL
            //temp9[key7].grossSharePL = sumGrossProceeds / sumBuyQuantity

            /*sumGrossWinsQuantity == 0 ? temp9[key7].grossSharePLWins = 0 : temp9[key7].grossSharePLWins = sumGrossWins / sumGrossWinsQuantity
            sumGrossLossQuantity == 0 ? temp9[key7].grossSharePLLoss = 0 : temp9[key7].grossSharePLLoss = sumGrossLoss / sumGrossLossQuantity*/
            temp9[key7].grossSharePLWins = sumGrossSharePLWins
            temp9[key7].grossSharePLLoss = sumGrossSharePLLoss
            temp9[key7].highGrossSharePLWin = highGrossSharePLWin;
            temp9[key7].highGrossSharePLLoss = highGrossSharePLLoss;

            /*******************
             * Net proceeds and P&L
             *******************/
            temp9[key7].netProceeds = sumNetProceeds;
            temp9[key7].netWins = sumNetWins;
            temp9[key7].netLoss = sumNetLoss;
            temp9[key7].netSharePL = sumNetSharePL
            //temp9[key7].netSharePL = sumNetProceeds / sumBuyQuantity

            /*sumNetWinsQuantity == 0 ? temp9[key7].netSharePLWins = 0 : temp9[key7].netSharePLWins = sumNetWins / sumNetWinsQuantity
            sumNetLossQuantity == 0 ? temp9[key7].netSharePLLoss = 0 : temp9[key7].netSharePLLoss = sumNetLoss / sumNetLossQuantity*/
            temp9[key7].netSharePLWins = sumNetSharePLWins
            temp9[key7].netSharePLLoss = sumNetSharePLLoss
            temp9[key7].highNetSharePLWin = highNetSharePLWin;
            temp9[key7].highNetSharePLLoss = highNetSharePLLoss;

            /*******************
             * Counts
             *******************/
            temp9[key7].executions = sumExecutions
            temp9[key7].trades = sumTrades

            temp9[key7].grossWinsQuantity = sumGrossWinsQuantity
            temp9[key7].grossLossQuantity = sumGrossLossQuantity
            temp9[key7].grossWinsCount = sumGrossWinsCount
            temp9[key7].grossLossCount = sumGrossLossCount

            temp9[key7].netWinsQuantity = sumNetWinsQuantity
            temp9[key7].netLossQuantity = sumNetLossQuantity
            temp9[key7].netWinsCount = sumNetWinsCount
            temp9[key7].netLossCount = sumNetLossCount


        }
        for (let key in pAndL) delete pAndL[key]
        Object.assign(pAndL, temp9)
        //console.log(" -> P&L: " + JSON.stringify(pAndL))


        //console.log(" -> Created trades table successfully");
        resolve()
    })
}

/* ---- 4: UPLOAD TO PARSE TRADES  ---- */
/**
 * Which account a day's incoming trades belong to.
 *
 * Read off the trades themselves rather than passed in, because every writer
 * already has them in hand and the label is the only account identity the data
 * carries. Falls back to the executions: a day can legitimately hold executions
 * with no completed trade (an entry whose position is still open), and that
 * document still has to be stamped or it would be invisible to its own account.
 *
 * One account per import by construction -- the MT5 sync posts one login per
 * request and a CSV is one account's statement -- so a mixed day means something
 * upstream is wrong and is worth a line in the log rather than a silent pick.
 */
function accountOfDay(dayUnix) {
    const labels = new Set()
    for (const t of (trades[dayUnix] || [])) if (t && t.account) labels.add(t.account)
    for (const e of (executions[dayUnix] || [])) if (e && e.account) labels.add(e.account)
    if (labels.size > 1) {
        console.log(` -> WARNING ${dayjs.unix(dayUnix).format("YYYY-MM-DD")} carries ${labels.size} accounts (${[...labels].join(", ")}); storing the first`)
    }
    return [...labels][0] || ""
}

/**
 * Server-side sibling of addOrder.js's ensureManualAccount(): registers an
 * account label on the user (so it shows up in the account-profile switcher) if
 * it isn't there yet. ParseNode+masterKey because this runs under Node, not in
 * the browser.
 */
export async function useEnsureAccountRegistered(ParseNode, account) {
    if (!account) return
    const query = new ParseNode.Query(ParseNode.User)
    query.equalTo('objectId', currentUser.value.objectId)
    const user = await query.first({ useMasterKey: true })
    if (!user) return
    const accounts = user.get('accounts') || []
    if (accounts.find(a => a.value === account)) return
    accounts.push({ value: account, label: account })
    user.set('accounts', accounts)
    await user.save(null, { useMasterKey: true })
}

/**
 * One execution-row half (entry or exit) in the shape createTempExecutions/
 * createExecutions/createTrades already expect -- mirrors addOrder.js's unexported
 * buildRow(), reimplemented here rather than imported because addOrder.js is a
 * client-only module (Parse.User.current(), window.location) and cannot be
 * required from the server.
 */
function buildSheetRow(account, note) {
    return {
        Account: account || 'Manual',
        Currency: 'USD',
        Type: 'forex',
        SymbolOriginal: '', Symbol: '',
        Comm: '0', SEC: '0', TAF: '0', NSCC: '0', Nasdaq: '0',
        'ECN Remove': '0', 'ECN Add': '0',
        'Gross Proceeds': '0', 'Net Proceeds': '0',
        'Clr Broker': '', Liq: '', Note: note || ''
    }
}

/**
 * Build and merge ONE manual trade from a Google Sheet row into the active
 * account's day document. Server-side sibling of addOrder.js's
 * useAddManualOrder()+upsertDay() -- same shape, same shared-globals pipeline
 * (useBuildManualTrades), but using ParseNode+masterKey throughout instead of the
 * client Parse SDK, because this runs inside index.mjs under Node.
 *
 * The Sheet's own realized $ result (`resultAmount`) is written straight into
 * 'Gross Proceeds'/'Net Proceeds' -- createTrades carries those through to
 * trde.grossProceeds/netProceeds with no independent price-diff recomputation
 * (addTrades.js ~439-482), so this is exactly as authoritative as a live price
 * feed would be, without needing one. Entry/exit PRICE is display only; exitPrice
 * is a best-available hint (TP on a win, SL on a loss, else entry) since the Sheet
 * does not record the actual fill.
 *
 * Idempotent by `sheetRowId`: re-syncing the same Sheet row (an edit) replaces the
 * previously-saved trade AND its backing execution rows in place, rather than
 * appending a second copy -- re-running useCreateBlotter/useCreatePnL on a merge
 * that still contained the old copy would double-count that row in every stat.
 */
export async function useSaveSheetTrade(ParseNode, { account, dateUnix, tz, side, symbol, lot, entryPrice, exitPriceHint, resultAmount, note, sheetRowId }) {
    const isLong = String(side || '').trim().toLowerCase() !== 'sell'
    const dayStart = dayjs.unix(dateUnix).tz(tz)
    const tD = dayStart.format('MM/DD/YYYY')
    // The Sheet records a date, not a time. Two different rows landing on the same
    // literal second would otherwise collide in createTrades' grouping, so each row
    // gets a synthetic time derived from its own (stable) row number -- distinct
    // between rows, and unchanged across re-edits of the SAME row.
    const seedSeconds = (Number(sheetRowId.split(':').pop()) * 7) % 86396
    const entryClock = dayjs.unix(seedSeconds).utc().format('HH:mm:ss')
    const exitClock = dayjs.unix(seedSeconds + 1).utc().format('HH:mm:ss')

    tradesData.length = 0
    const entryRow = buildSheetRow(account, note)
    entryRow.SymbolOriginal = symbol; entryRow.Symbol = symbol
    entryRow.Side = isLong ? 'B' : 'SS'
    entryRow['T/D'] = tD; entryRow['S/D'] = tD
    entryRow.Qty = String(lot); entryRow.Price = String(entryPrice)
    entryRow['Exec Time'] = entryClock
    tradesData.push(entryRow)

    const exitRow = buildSheetRow(account, note)
    exitRow.SymbolOriginal = symbol; exitRow.Symbol = symbol
    exitRow.Side = isLong ? 'S' : 'BC'
    exitRow['T/D'] = tD; exitRow['S/D'] = tD
    exitRow.Qty = String(lot)
    exitRow.Price = String(exitPriceHint != null ? exitPriceHint : entryPrice)
    exitRow['Exec Time'] = exitClock
    exitRow['Gross Proceeds'] = String(resultAmount)
    exitRow['Net Proceeds'] = String(resultAmount)
    tradesData.push(exitRow)

    // createTempExecutions reads this as a global, not as a parameter -- without
    // setting it here it would silently use whatever this process last left it
    // at (or 'America/New_York' default), bucketing the row onto the wrong day.
    timeZoneTrade.value = tz
    selectedBroker.value = 'manual'
    uploadMfePrices.value = false
    for (const k in executions) delete executions[k]
    for (const k in trades) delete trades[k]
    for (const k in blotter) delete blotter[k]
    for (const k in pAndL) delete pAndL[k]

    await useBuildManualTrades()

    // Exactly one day bucket should exist (both rows share T/D), but guard rather
    // than assume -- an empty trades[dayUnix] would mean the row's own entry/exit
    // got grouped onto dayjs's own idea of "today" instead, which must not happen
    // silently.
    const builtDayUnix = Object.keys(trades)[0]
    if (!builtDayUnix || !(trades[builtDayUnix] || []).length) {
        throw new Error('Sheet row did not produce a trade (check date/side/entryPrice)')
    }
    for (const t of trades[builtDayUnix]) { t.account = account; t.sheetRowId = sheetRowId }
    for (const e of (executions[builtDayUnix] || [])) { e.account = account; e.sheetRowId = sheetRowId }

    const parseObject = ParseNode.Object.extend('trades')
    const scoped = new ParseNode.Query(parseObject)
    scoped.equalTo('user', { __type: 'Pointer', className: '_User', objectId: currentUser.value.objectId })
    scoped.equalTo('dateUnix', Number(builtDayUnix))
    scoped.equalTo('account', account)
    const legacy = new ParseNode.Query(parseObject)
    legacy.equalTo('user', { __type: 'Pointer', className: '_User', objectId: currentUser.value.objectId })
    legacy.equalTo('dateUnix', Number(builtDayUnix))
    legacy.doesNotExist('account')
    const existing = (await ParseNode.Query.or(scoped, legacy).find({ useMasterKey: true }))[0]

    // Drop any prior copy of THIS row before merging the fresh one in -- the
    // de-dup key is sheetRowId, not position in the array.
    const priorTrades = existing ? (existing.get('trades') || []).filter(t => t.sheetRowId !== sheetRowId) : []
    const priorExecs = existing ? (existing.get('executions') || []).filter(e => e.sheetRowId !== sheetRowId) : []
    const mergedTrades = priorTrades.concat(trades[builtDayUnix])
    const mergedExecs = priorExecs.concat(executions[builtDayUnix] || [])

    trades[builtDayUnix] = mergedTrades
    executions[builtDayUnix] = mergedExecs
    await useCreateBlotter()
    await useCreatePnL()

    const object = existing || new parseObject()
    if (!existing) {
        object.set('user', { __type: 'Pointer', className: '_User', objectId: currentUser.value.objectId })
        object.set('date', new Date(dayStart.format('YYYY-MM-DD')))
        object.set('dateUnix', Number(builtDayUnix))
        const ACL = new ParseNode.ACL()
        ACL.setReadAccess(currentUser.value.objectId, true)
        ACL.setWriteAccess(currentUser.value.objectId, true)
        object.setACL(ACL)
    }
    object.set('account', account)
    object.set('executions', mergedExecs)
    object.set('trades', mergedTrades)
    object.set('blotter', blotter[builtDayUnix])
    object.set('pAndL', pAndL[builtDayUnix])
    object.set('openPositions', mergedTrades.some(t => t.openPosition))
    await object.save(null, { useMasterKey: true })

    const savedTrade = mergedTrades.find(t => t.sheetRowId === sheetRowId)
    return { dateUnix: Number(builtDayUnix), tradeId: savedTrade && savedTrade.id }
}

/**
 * The account labels in the import useImportTrades has just staged -- read off the
 * parsed rows, before anything is written. The server checks these against the
 * user's allowed accounts (see /api/trades) between staging and upload.
 */
export function useStagedImportAccounts() {
    return [...new Set(tradesData.map((row) => row && row.Account).filter(Boolean))]
}

/**
 * Drop everything an API import has staged in this module and the shared globals.
 * useUploadTrades runs it after a successful upload; /api/trades runs it when it
 * refuses an import, because these are process-wide and a refused import left
 * here would be uploaded with the next one.
 */
export function useDiscardStagedImport() {
    for (let key in executions) delete executions[key]
    for (let key in trades) delete trades[key]
    for (let key in blotter) delete blotter[key]
    for (let key in pAndL) delete pAndL[key]

    tradesData.length = 0
    // The account labels collected while parsing. Left behind by a REFUSED import,
    // they were registered on the user by the next real upload -- a rejected account
    // showing up in the account switcher.
    tradeAccounts.length = 0

    existingTradesArray.length = 0
    tempExecutions.length = 0
    tradedSymbols.length = 0
    ohlcv.length = 0
    openPositionsParse.length = 0
    mfePrices.length = 0
    openPositionsFile.length = 0
}

export async function useUploadTrades(param99, param0) {

    console.log("\nUPLOADING TRADES")
    spinnerLoadingPage.value = true
    //spinnerLoadingPageText.value = "Uploading and storing trades(s) ..."

    let numberOfDates = 0
    let i = 0
    //Function uplaod trades to parse
    const uploadToParse = async (param1, param2, param3) => {
        return new Promise(async (resolve, reject) => {
            //console.log(" -> Parse param2 is " + param2)
            //spinnerLoadingPageText.value = "Uploading data from " + dayjs.unix(param1).format("DD MMMM YYYY") + "  to database ..."
            let parseObject
            let object
            if (param99 === "api") {
                let ParseNode = param0
                parseObject = ParseNode.Object.extend(param2);
                // Replace the day: destroy any existing document(s) for this day, then
                // create a fresh one with the full current set of trades. The sync
                // always sends the complete window, so the incoming day is
                // authoritative — this makes re-imports pick up extra same-day trades
                // (a 2nd/3rd trade on a day first imported with one) and never
                // duplicates a day. Delete-then-create avoids stale-object update
                // errors ("Object not found").
                /* Scoped to ONE account, which is what makes two accounts able to
                   trade the same day at all.
                   The sync posts a single account per request, and this used to
                   destroy every document for the date regardless of whose trades
                   were in it -- so the second account either wiped the first
                   account's day or, via the count floor below, was refused
                   outright. Neither failure said anything in the log.
                   The `doesNotExist` leg adopts a day document written before the
                   account column existed (or restored from a snapshot taken then)
                   instead of leaving it behind as a duplicate of the date. */
                const dayAccount = accountOfDay(param1)
                const scoped = new ParseNode.Query(parseObject);
                scoped.equalTo("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
                scoped.equalTo("dateUnix", Number(param1))
                scoped.equalTo("account", dayAccount)
                const legacy = new ParseNode.Query(parseObject);
                legacy.equalTo("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
                legacy.equalTo("dateUnix", Number(param1))
                legacy.doesNotExist("account")
                const existingQuery = ParseNode.Query.or(scoped, legacy)
                const existingDocs = await existingQuery.find({ useMasterKey: true })

                // "The incoming day is authoritative" assumes every sync run sees the
                // full picture -- but MT5's history_deals_get/positions_get can return
                // an incomplete list on a given tick (terminal hiccup, reconnect, an API
                // timing glitch), and destroy-then-create has no memory of what was
                // there before. Confirmed in practice: a day's trade count silently
                // dropped (e.g. 19 -> 7) between sync runs with nothing on the user's
                // end to explain it. Never let this day's CLOSED trade count go DOWN:
                // if what we're about to write has fewer closed trades than what's already
                // stored, keep the existing document instead of destroying it.
                //
                // We compare CLOSED trades only: open positions are transient and legitimately
                // leave this day when they close and move to their closeTd bucket.
                if (param2 === "trades" && existingDocs.length) {
                    const existingClosed = (existingDocs[0].get("trades") || []).filter(t => !t.openPosition).length
                    const incomingClosed = (trades[param1] || []).filter(t => !t.openPosition).length
                    if (incomingClosed < existingClosed) {
                        console.log(` -> Skipping ${dayjs.unix(param1).format("YYYY-MM-DD")}: incoming ${incomingClosed} closed trade(s) < existing ${existingClosed}, keeping existing document`)
                        i++
                        if (i == numberOfDates) { resolve("resolve") } else { resolve() }
                        return
                    }
                }

                // If this day has no trades left (its former open positions closed on later
                // days) and holds no new open positions, clean up any existing document
                // so the day doesn't linger as an empty ghost or duplicate.
                if (param2 === "trades" && !(trades[param1] || []).length && !param3) {
                    if (existingDocs.length) await ParseNode.Object.destroyAll(existingDocs, { useMasterKey: true })
                    console.log(` -> Cleaned up empty day ${dayjs.unix(param1).format("YYYY-MM-DD")} (all trades closed on later days)`)
                    i++
                    if (i == numberOfDates) { resolve("resolve") } else { resolve() }
                    return
                }

                // Rewrite the stored day IN PLACE rather than destroy it and create a new
                // one. Between the destroy and the save there is a window (~0.3 s per day
                // while an import runs, measured) in which the day does not exist, and a
                // page that loads then simply lacks it -- a Calendar with one day blank
                // that comes back by itself. Every new closed trade triggers an import
                // that rewrites the whole sliding window, so it happened all day. A save
                // of an existing document is one atomic write; only a duplicate of the
                // same day (never expected, but possible from older imports) is removed.
                if (existingDocs.length > 1) await ParseNode.Object.destroyAll(existingDocs.slice(1), { useMasterKey: true })
                object = existingDocs.length ? existingDocs[0] : new parseObject();
                object.set("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
            } else {
                parseObject = Parse.Object.extend(param2);
                object = new parseObject();
                object.set("user", Parse.User.current())
            }

            object.set("date", new Date(dayjs.unix(param1).format("YYYY-MM-DD")))
            object.set("dateUnix", Number(param1))
            object.set("openPositions", param3)
            if (param2 == "trades") {
                // The account this day belongs to. Without it the document is
                // invisible to the account profile and collides with the other
                // account's day on the next import.
                object.set("account", accountOfDay(param1))
                // Same missing-day case as in uploadFunction: write an empty array
                // rather than leaving the field unset, so every day document has the
                // shape the readers expect.
                // executions is still keyed by td (the entry day), but param1 is now
                // the close-day bucket key. Gather executions from every entry-day that
                // contributed trades to this close-day bucket. For pure open-position
                // days param1 equals td, so executions[param1] is the right answer.
                const dayTrades = trades[param1] || []
                const entryDays = [...new Set(dayTrades.map(t => t.td))]
                const dayExecutions = entryDays.length
                    ? entryDays.flatMap(tdKey => executions[tdKey] || [])
                    : (executions[param1] || [])
                object.set("executions", dayExecutions)
                object.set("trades", trades[param1] || [])
                object.set("blotter", blotter[param1])
                object.set("pAndL", pAndL[param1])
            }
            if (param2 == "cashJournals") {
                object.set("cashJournal", cashJournals.value[param1])
            }
            if (param99 === "api") {
                let ParseNode = param0
                const ACL = new ParseNode.ACL();
                ACL.setReadAccess(currentUser.value.objectId, true);
                ACL.setWriteAccess(currentUser.value.objectId, true);
                object.setACL(ACL);
            } else {
                object.setACL(new Parse.ACL(Parse.User.current()));
            }

            // save(attrs, options): the options belong in the SECOND argument. Passed as
            // the first they were taken as an attribute (a stray `useMasterKey: true`
            // field on every day doc) and no master key was sent at all. Creating a
            // document needs no permission check so it went unnoticed; updating one in
            // place (above) does, and Parse answered "Object not found".
            object.save(null, param99 === "api" ? { useMasterKey: true } : undefined)
                .then((object) => {

                    console.log(" -> Saved " + param2 + " with id " + object.id)
                    i++
                    if (i == numberOfDates) {
                        //console.log("resolve")
                        resolve("resolve")
                    } else {
                        resolve()
                    }

                }, (error) => {
                    console.log('Failed to create new trade, with error code: ' + error.message);
                    spinnerLoadingPage.value = false
                    // Settle the promise so useUploadTrades doesn't hang forever and
                    // the /api/trades request can respond (was causing a 120s timeout).
                    reject(error)
                });
        })
    }


    const uploadFunction = async (param) => {
        //console.log(" -> Upload function for "+param)
        return new Promise(async (resolve, reject) => {
            let keys
            i = 0
            numberOfDates = 0

            if (param == "trades") {
                // Since trades are now bucketed by CLOSE date (closeTd) rather than
                // open date (td), the set of day-keys to upload is the union of:
                //   - days in `trades` (each close-day bucket, plus open-position days)
                //   - days in `executions` that have NO closed trades yet (open-only days)
                // Using trades as the primary set covers all closed days. We also need
                // execution-only days (all-open) so their open-position document is still
                // written to the DB, which is what lets getOpenPositionsParse pick them
                // up on the next sync and pair them with their eventual closing legs.
                const tradeKeys = new Set(Object.keys(trades))
                const execKeys = new Set(Object.keys(executions))
                // Add execution-only days (open positions with no closed trade yet)
                for (const k of execKeys) {
                    if (!tradeKeys.has(k)) tradeKeys.add(k)
                }
                keys = [...tradeKeys]
                numberOfDates = keys.length
            }
            if (param == "cashJournals") {
                keys = Object.keys(cashJournals.value)
                numberOfDates = Object.keys(cashJournals.value).length
            }
            console.log("num of dates " + numberOfDates)
            for (const key of keys) {
                //console.log(" key "+key)
                //console.log(" trades "+JSON.stringify(trades[key]))
                // A date can reach here with executions but no assembled trades -- a day
                // whose executions all still belong to open positions is the ordinary
                // case. Reading .findIndex off that missing entry threw an UNCAUGHT
                // exception inside the /api/trades request, which killed the whole
                // server mid-sync and restart-looped it, so the app served nothing at
                // all (no history, dropped connections) until the next start.
                const checkIfOpenPositions = (trades[key] || []).some(x => x.openPosition == true)
                const promise = await uploadToParse(key, param, checkIfOpenPositions)
                //console.log("promise " + JSON.stringify(promise))
                if (promise == "resolve") resolve()
            }
        })
    }

    const checkTradeAccounts = async () => {
        return new Promise(async (resolve, reject) => {
            const updateTradeAccounts = async (param, param2) => {
                let parseObject
                let query
                if (param99 === "api") {
                    let ParseNode = param0
                    parseObject = ParseNode.Object.extend("_User");
                    query = new ParseNode.Query(parseObject);
                } else {
                    parseObject = Parse.Object.extend("_User");
                    query = new Parse.Query(parseObject);
                }

                query.equalTo("objectId", currentUser.value.objectId);
                const results = await query.first(param99 === "api" ? { useMasterKey: true } : undefined);
                //console.log(" results "+JSON.stringify(results))
                if (results) {
                    results.set("accounts", param)
                    //console.log("param 2" + JSON.stringify(param2))
                    /* Registering the account is all this does now.
                       It used to also append the label to the localStorage account
                       filter, so an import switched what the app was showing. The
                       active account is a profile on this same user record now
                       (utils/mt5Accounts.js), chosen deliberately in the Nav
                       switcher -- an import must not move it. The new account
                       appears in that switcher as soon as it is registered here. */
                    if (param99 === "api") {
                        await results.save(null, { useMasterKey: true }) //very important to have await or else too quick to update
                    } else {
                        await results.save()
                    }
                } else {
                    alert("Update query did not return any results")
                }
            }

            if (currentUser.value.accounts) {
                tradeAccounts.forEach(element => {
                    let check = currentUser.value.accounts.find(x => x.value == element)
                    //console.log("check "+JSON.stringify(check))
                    if (!check) {
                        let tempArray = currentUser.value.accounts
                        let temp = {}
                        temp.value = tradeAccounts[0]
                        temp.label = tradeAccounts[0]
                        tempArray.push(temp)
                        updateTradeAccounts(tempArray, temp.value)
                    }
                });
            } else {
                let tempArray = []
                tradeAccounts.forEach(element => {
                    let temp = {}
                    temp.value = element
                    temp.label = element
                    tempArray.push(temp)
                    updateTradeAccounts(tempArray, temp.value)
                })
            }
        })
    }

    const updateOpenPositions = async (param1, param2, param3, param4) => {
        //console.log(" -> Upload function for "+param)
        return new Promise(async (resolve, reject) => {
            console.log(" -> Updating open position " + param1 + " from " + param2)
            let parseObject
            let query
            if (param99 === "api") {
                let ParseNode = param0
                parseObject = ParseNode.Object.extend("trades");
                query = new ParseNode.Query(parseObject);
                query.equalTo("user", { "__type": "Pointer", "className": "_User", "objectId": currentUser.value.objectId })
            } else {
                parseObject = Parse.Object.extend("trades");
                query = new Parse.Query(parseObject);
            }

            query.equalTo("dateUnix", param2);

            /* Two accounts can now hold a day with the same dateUnix, and .first()
               would close the position on whichever document happened to come
               back -- leaving the real one open forever and closing a position
               that is still running. param4 is the position's own account label.
               Prefer its exact document; fall back to one written before the
               column existed, which belongs to whoever asks. */
            const candidates = await query.find(param99 === "api" ? { useMasterKey: true } : undefined);
            const results = param4
                ? (candidates.find((d) => d.get('account') === param4)
                    || candidates.find((d) => !d.get('account')))
                : candidates[0];
            //console.log(' results '+JSON.stringify(results))
            if (results) {
                let parsedRes = JSON.parse(JSON.stringify(results))

                let openPositions = false

                //console.log("unix time "+ object.get('dateUnix'));
                let tempTrades = parsedRes.trades
                //console.log("tempTrades "+JSON.stringify(tempTrades))
                let openPositionIndex = tempTrades.findIndex(x => x.id == param1)
                //console.log(" openPositionIndex " + openPositionIndex)
                if (openPositionIndex != -1) {
                    const closeDay = dayjs.unix(param3).tz(timeZoneTrade.value).startOf('day').unix()
                    if (closeDay !== Number(param2)) {
                        // The swing trade closed on a different day and is now stored under
                        // that close day's document (closeTd). Remove it from this opening-day
                        // document so it is not duplicated across both days.
                        tempTrades.splice(openPositionIndex, 1)
                    } else {
                        tempTrades[openPositionIndex].openPosition = false
                        tempTrades[openPositionIndex].exitTime = param3
                    }
                }

                if (tempTrades.length === 0) {
                    // No trades left on the opening day: destroy the document cleanly
                    if (param99 === "api") {
                        await results.destroy({ useMasterKey: true })
                    } else {
                        await results.destroy()
                    }
                    return resolve()
                }

                for (let index = 0; index < tempTrades.length; index++) {
                    const element = tempTrades[index];
                    if (element.openPosition) {
                        openPositions = true
                    }
                }
                //console.log(" openPositions "+JSON.stringify(openPositions))
                results.set("openPositions", openPositions)
                results.set("trades", tempTrades)
                if (param99 === "api") {
                    await results.save(null, { useMasterKey: true })
                    resolve()
                } else {
                    await results.save()
                    resolve()
                }

            } else {
                alert("Update query did not return any results")
            }
        })
    }

    checkTradeAccounts()


    const loopOpenPositionsParse = async (param1, param2) => {
        // here we flag position in Parse DB as open or closed
        // when parsing currnt import, check if symbol is is Parse
        // if yes, extract existing parse data, add to openPositionsParse array and compare to current import
        // if still open, then it gets added to openPositionsFile. If not, then not added
        // thereby, if openPositionsParse element is not in openPositionsFile that means the trade has been close
        // But this has a flaw : if there are other symbols in parse that are not in the current import file, all these other symbols in Parse will get flagged as closed
        // So trying to filter with exitTime
        return new Promise(async (resolve, reject) => {
            for (let index = 0; index < openPositionsParse.length; index++) {
                const element = openPositionsParse[index];
                console.log(" element id "+JSON.stringify(element.id))
                console.log(" element exit time "+JSON.stringify(element.exitTime))
                //console.log(" element exit price "+JSON.stringify(element.exitPrice))
                //console.log(" element openPosition "+JSON.stringify(element.openPosition))
                
                if(element.exitTime != 0){
                    await updateOpenPositions(element.id, element.td, element.exitTime, element.account)
                }

                /*let opIndex = openPositionsFile.findIndex(x => x.id == element.id)
                if (opIndex == -1) {
                    //open positions parse element not anymore in openPositionsFile = trade is now closed
                    await updateOpenPositions(element.id, element.td, element.exitTime)
                }*/
                if ((index + 1) == openPositionsParse.length) {
                    resolve()
                }
            }
        })
    }

    if (Object.keys(executions).length > 0) await uploadFunction("trades")
    if (Object.keys(executions).length > 0 && mfePrices.length > 0) await useUpdateMfePrices(param99, param0)
    if (openPositionsParse.length > 0) {
        await loopOpenPositionsParse()
    }
    if (param99 == "api") {
        useDiscardStagedImport()
    }
    else {
        window.location.href = "/dashboard"
    }

}
