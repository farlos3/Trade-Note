import express from 'express';
import compression from 'compression';
import { ParseServer } from 'parse-server'
//var ParseDashboard = require('parse-dashboard');
import ParseNode from 'parse/node.js'
import path from 'path'
import fs from 'fs'
import axios from 'axios'
import * as Vite from 'vite'
import { MongoClient } from "mongodb"
import Proxy from 'http-proxy'
import { useImportTrades, useGetExistingTradesArray, useUploadTrades, useSaveSheetTrade, useEnsureAccountRegistered, useStagedImportAccounts, useDiscardStagedImport } from './src/utils/addTrades.js';
import { useEnsureTechniqueTag, useAssignTag } from './src/utils/daily.js';
import { orderError, changeError } from './src/utils/orderRules.js';
import { nextLockState, LOCK_PCT, streakLockUntil } from './src/utils/riskLock.js';
import { currentUser, uploadMfePrices } from './src/stores/globals.js';
import { useGetTimeZone } from './src/utils/utils.js';
import { fetchDayDocs, fetchNotes, fetchTradesFingerprint, fetchDiaries, fetchEntryReviews } from './mcp-server/db.mjs';
import Anthropic from '@anthropic-ai/sdk';
import dayjs from 'dayjs';
import dayjsUtc from 'dayjs/plugin/utc.js';
import dayjsTimezone from 'dayjs/plugin/timezone.js';
dayjs.extend(dayjsUtc); dayjs.extend(dayjsTimezone);
import { flattenTrades, computeStats, findBehaviorPatterns, computeDailyBreakdown } from './mcp-server/analysis.mjs';
import { buildSystemPrompt, headingsFor, normalizeLang, deriveMetrics } from './mcp-server/skills/behavior-coach.mjs';
import { buildDayCoachPrompt, shapeDayTrades, toGeminiContents, toOpenAIMessages, stripThinking } from './mcp-server/skills/day-coach.mjs';
import Stripe from 'stripe';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';

/* CLOUDFLARE R2 (S3-compatible) image storage */
let r2Client = null
const r2Endpoint = process.env.R2_ENDPOINT || (process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : null)
const r2Bucket = process.env.R2_BUCKET
const r2PublicUrl = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '')
const r2Enabled = !!(r2Endpoint && r2Bucket && r2PublicUrl && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
if (r2Enabled) {
    r2Client = new S3Client({
        region: 'auto',
        endpoint: r2Endpoint,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID,
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
        }
    })
    console.log("\nCLOUDFLARE R2 enabled -> " + r2PublicUrl)
} else {
    console.log("\nCLOUDFLARE R2 not configured -> screenshots will be stored as base64 in MongoDB")
}


/* STRIPE VAR */
let stripeSk //secret key
let stripePk // public key
let stripePriceId
let stripeTrialPeriod

if (process.env.STRIPE_SK) {
    stripeSk = new Stripe(process.env.STRIPE_SK);
    stripePk = process.env.STRIPE_PK
    stripePriceId = process.env.STRIPE_PRICE_ID
    stripeTrialPeriod = process.env.STRIPE_TRIAL_PERIOD
}

/* END STRIPE */

let databaseURI

if (process.env.MONGO_URI) {
    databaseURI = process.env.MONGO_URI
} else if (process.env.MONGO_ATLAS) {
    databaseURI = "mongodb+srv://" + process.env.MONGO_USER + ":" + process.env.MONGO_PASSWORD + "@" + process.env.MONGO_URL + "/" + process.env.TRADENOTE_DATABASE + "?authSource=admin"
} else {
    databaseURI = "mongodb://" + process.env.MONGO_USER + ":" + process.env.MONGO_PASSWORD + "@" + process.env.MONGO_URL + ":" + process.env.MONGO_PORT + "/" + process.env.TRADENOTE_DATABASE + "?authSource=admin"
}

console.log("\nCONNECTING TO MONGODB")
let hiddenDatabaseURI = databaseURI.replace(/:\/\/[^@]*@/, "://***@")
console.log(' -> Database URI ' + hiddenDatabaseURI)

let tradenoteDatabase = process.env.TRADENOTE_DATABASE

var app = express();
// Gzip every response, including the dev-mode Vite proxy's (it pipes into the same
// res.write/res.end this middleware patches). Vite's dev server sends module code
// completely uncompressed -- e.g. echarts alone is a 2.6MB transfer on every full
// page load that imports it (Dashboard.vue, PlanVsActual.vue), since this app
// reloads the document on every nav instead of routing client-side.
app.use(compression());
app.use(express.json({ limit: '30mb' }));

const port = process.env.TRADENOTE_PORT;
const PROXY_PORT = 39482;

// SERVER

let server = null

export let allowRegister = false


/**************************** APIs ****************************/

const setupApiRoutes = (app) => {

    // Defined FIRST: Express evaluates middleware references when a route is
    // REGISTERED, not when it is called, so a const declared further down the
    // function is still in its temporal dead zone for every route above it
    // ("Cannot access 'requireAuth' before initialization" at boot).
    /**
     * Gate for the endpoints that hand out real account data: open positions,
     * balances, the daily P&L breakdown, the journal notes. They had no auth at
     * all, which is survivable on a LAN and unacceptable the moment this is
     * hosted -- anyone with the URL could read the whole journal.
     *
     * Accepts EITHER credential, because two very different callers use these:
     *   - the MT5 host agents, which already carry an `api-key`
     *   - the browser, which has a Parse session from logging in
     *
     * EventSource cannot set request headers, so the SSE stream also accepts the
     * session token as a query parameter. It is the same bearer secret either
     * way; hosting terminates TLS, which is what keeps it off the wire.
     */
    const requireAuth = async (req, res, next) => {
        if (req.headers['api-key'] || req.query['api-key']) {
            return validateApiKey(req, res, next)
        }
        const token = req.headers['x-parse-session-token'] || req.query.session
        if (token) {
            try {
                const q = new ParseNode.Query(ParseNode.Session)
                q.equalTo('sessionToken', token)
                q.include('user')
                const session = await q.first({ useMasterKey: true })
                if (session) {
                    const user = session.get('user')
                    // Downstream handlers read currentUser (fetchNotes scopes its
                    // query by it), so it has to be populated here as well.
                    if (user) {
                        currentUser.value = JSON.parse(JSON.stringify(user))
                        // Scope data reads to whoever actually logged in, rather
                        // than to TRADENOTE_USER (see getUserFilter in db.mjs).
                        req.tradenoteUserId = user.id
                    }
                    return next()
                }
            } catch (e) {
                console.log(` -> session lookup failed: ${e.message}`)
            }
        }
        return res.status(401).send({ error: 'unauthorized' })
    }


    app.post("/api/parseAppId", (req, res) => {
        //console.log("\nAPI : post APP ID")
        //console.log(process.env.APP_ID)
        res.send(process.env.APP_ID)
    });

    app.post("/api/registerPage", (req, res) => {
        //console.log("\nAPI : post APP ID")
        //console.log(" REGISTER_OFF "+process.env.REGISTER_OFF)
        res.send(process.env.REGISTER_OFF)
    });

    app.post("/api/posthog", (req, res) => {
        //console.log("\nAPI : posthog")
        if (process.env.ANALYTICS_OFF) {
            res.send("off")
        } else {
            res.send("phc_FxkjH1O898jKu0yiELC3aWKda3vGov7waGN0weU5kw0")
        }
    });


    /**********************************************
     * CLOUD / STRIPE
     **********************************************/

    app.post("/api/checkCloudPayment", async (req, res) => {
        // Used for checking if can access add*, in case it's a paying user
        let currentUser = req.body.currentUser
        //console.log(" currentUser "+JSON.stringify(currentUser))
        //console.log(" current user " + JSON.stringify(req.body.currentUser))
        if (process.env.STRIPE_SK) {
            //console.log("\nAPI : checkCloudPayment")
            // Check if user is stripe customer

            // Check if user has paying customer 
            if (currentUser.hasOwnProperty("paymentService") && currentUser.paymentService.hasOwnProperty("subscriptionId")) {
                /// if yes, let inn, status 200
                const activeSubscription = ['active', 'trialing', 'past_due']
                const subscription = await stripeSk.subscriptions.retrieve(currentUser.paymentService.subscriptionId)
                if (activeSubscription.includes(subscription.status)) {
                    console.log(" -> User has valid subscription.");
                    res.status(200).send('OK');
                } else {
                    console.log(" -> User has invalid subscription.");
                    res.status(403).send('Forbidden');
                }

            }

            /// If not, check if user is within trial period
            else {

                // Convert createdAt to a Date object
                const createdAtDate = new Date(currentUser.createdAt);

                // Get the current time
                const currentDate = new Date();

                // Calculate the time difference in milliseconds
                const timeDifference = currentDate - createdAtDate;

                // Convert the time difference to days
                const differenceInDays = timeDifference / (1000 * 60 * 60 * 24); // Milliseconds to days

                //// if older, redirect to stripe / status 403
                if (differenceInDays > stripeTrialPeriod) {
                    console.log(" -> User is past trial period.");
                    res.status(403).send('Forbidden');
                }

                //// else, let inn, status 200
                else {
                    console.log(" -> User is within trial period.");
                    res.status(200).send('OK');
                }
            }




        } else {
            res.status(200).send('OK');
        }
    });

    app.post('/api/create-checkout-session', async (req, res) => {
        
        let return_url
        if (process.env.NODE_ENV == 'dev') {
            return_url = `http://localhost:${port}/checkoutSuccess?session_id={CHECKOUT_SESSION_ID}`
        }else{
            return_url = `https://app.tradenote.co/checkoutSuccess?session_id={CHECKOUT_SESSION_ID}`
        }

        //console.log(" -> return_url : "+return_url)
        const session = await stripeSk.checkout.sessions.create({
            ui_mode: 'embedded',
            line_items: [
                {
                    // Provide the exact Price ID (for example, pr_1234) of the product you want to sell
                    price: stripePriceId,
                    quantity: 1,
                },
            ],
            mode: 'subscription',
            return_url: return_url,
            automatic_tax: { enabled: true },
        });

        res.send({ clientSecret: session.client_secret });
    });

    app.get('/api/getStripePk', async (req, res) => {
        res.status(200).send(stripePk);
    })
    
    app.get('/api/session-status', async (req, res) => {
        try {
            console.log("Getting session status");
            const session = await stripeSk.checkout.sessions.retrieve(req.query.session_id);

            //console.log("Session retrieved:", JSON.stringify(session));

            res.send({
                session: session,
                status: session.status,
                customer_email: session.customer_details.email,
                customer_id: session.customer
            });
        } catch (error) {
            console.error("Error retrieving session:", error.message);
            res.status(500).send({ error: error.message });
        }
    });

    /******************* END CLOUD ****************************/

    app.get('/api/dockerVersion', async (req, res) => {
            console.log("Getting Docker Version");
            await axios.get("https://hub.docker.com/v2/namespaces/eleventrading/repositories/tradenote/tags")
            .then((response) => {
                //console.log(" -> data " + JSON.stringify(response.data))
                res.status(200).send(response.data);
            })
            .catch((error) => {
                res.status(500).send({ error: error.message });
            })
            .finally(function () {
                // always executed
            })
    });


    /**********************************************
     * TRADING-BEHAVIOR ANALYSIS (deterministic; reuses mcp-server/analysis.mjs)
     * GET /api/analysis/behavior?from=YYYY-MM-DD&to=YYYY-MM-DD&tz=Asia/Bangkok
     **********************************************/
    /* A bare YYYY-MM-DD must be read as midnight in the TRADE timezone, because
     * that is what a day document's dateUnix is (see CLAUDE.md: day docs bucket by
     * trade tz, not UTC). Parsing it as UTC midnight shifted every boundary by the
     * tz offset -- 7 hours for Asia/Bangkok -- so `from` landed 7 hours after the
     * day actually started and excluded that whole day. Single-day ranges returned
     * nothing at all; wider ranges silently dropped their first day. */
    const isoToUnix = (s, tz = 'UTC') => {
        if (!s) return undefined
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
            const d = dayjs.tz(s, tz)
            return d.isValid() ? d.unix() : undefined
        }
        const ms = Date.parse(s)
        return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000)
    }

    /* LLM analysis is optional and provider-agnostic.
     *
     * Set ANTHROPIC_API_KEY, GEMINI_API_KEY, or both. With both present,
     * AI_PROVIDER (anthropic|gemini) picks the winner; otherwise whichever key
     * exists is used. No key at all leaves the feature disabled and the client
     * keeps its free rule-based summary.
     *
     * Gemini goes over plain REST rather than @google/genai on purpose: axios is
     * already a dependency, and adding one means rebuilding the image AND
     * recreating the container's anonymous node_modules volume, which is a known
     * footgun in this project (see tradenote.sh's ERR_MODULE_NOT_FOUND recovery).
     */
    const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null
    const geminiKey = process.env.GEMINI_API_KEY || null
    // Groq (OpenAI-compatible REST). Also used by the History day chat below.
    const groqKey = process.env.GROQ_API_KEY || null

    /* "claude-cli": use the user's Claude SUBSCRIPTION through scripts/claude-bridge.mjs,
     * a small process on the host that runs the official `claude` CLI. It has to be
     * the host: this backend lives in a container that cannot see the CLI or its
     * login. Opt-in only (AI_PROVIDER=claude-cli) -- it is never picked
     * automatically, because it is not a key you can see being configured and it
     * spends plan usage rather than being billed per token. */
    const bridgeSecret = process.env.CLAUDE_BRIDGE_SECRET || null
    const bridgeUrl = (process.env.CLAUDE_BRIDGE_URL || 'http://host.docker.internal:8788').replace(/\/+$/, '')

    const AI_PROVIDER = (() => {
        const want = (process.env.AI_PROVIDER || '').toLowerCase()
        if (want === 'claude-cli') return bridgeSecret ? 'claude-cli' : null
        if (want === 'anthropic') return anthropic ? 'anthropic' : null
        if (want === 'gemini') return geminiKey ? 'gemini' : null
        if (want === 'groq') return groqKey ? 'groq' : null
        if (anthropic) return 'anthropic'
        if (geminiKey) return 'gemini'
        if (groqKey) return 'groq'
        return null
    })()

    // Default model per provider; ANALYSIS_MODEL overrides either.
    // Gemini defaults to flash (free tier; lite was too shallow), and to the floating
    // "-latest" alias rather than a pinned version: Google retires pinned models
    // for new keys ("no longer available to new users"), which is exactly how a
    // hard-coded gemini-2.5-flash broke here. The alias tracks the current model.
    // For claude-cli an empty model means "let the bridge choose" (its default is sonnet).
    const ANALYSIS_MODEL = process.env.ANALYSIS_MODEL
        // flash, not flash-lite: lite restated the numbers back instead of explaining them.
        || (AI_PROVIDER === 'gemini' ? 'gemini-flash-latest'
            // gpt-oss-120b: the strongest text model on Groq; this needs no image input.
            : AI_PROVIDER === 'groq' ? 'openai/gpt-oss-120b'
            : AI_PROVIDER === 'claude-cli' ? ''
            : 'claude-opus-5')

    // Gemini only: models tried in order when one is overloaded. ANALYSIS_FALLBACK_MODELS
    // (comma-separated) replaces the default fallback.
    const GEMINI_MODELS = [...new Set([ANALYSIS_MODEL, ...(process.env.ANALYSIS_FALLBACK_MODELS || (AI_PROVIDER === 'groq' ? 'qwen/qwen3.8-27b' : 'gemini-flash-lite-latest'))
        .split(',').map((m) => m.trim()).filter(Boolean)])]

    if (AI_PROVIDER) {
        console.log(`\nAI ANALYSIS enabled -> ${AI_PROVIDER} (${ANALYSIS_MODEL || 'bridge default'})` + (AI_PROVIDER === 'claude-cli' ? ` via ${bridgeUrl}` : ''))
    } else {
        console.log("\nAI ANALYSIS not configured -> set ANTHROPIC_API_KEY or GEMINI_API_KEY (rule-based summary still works)")
    }

    /**
     * One call, whichever provider is configured. Returns
     * { summary, model, refused } so the route stays provider-agnostic.
     */
    const runAnalysisModel = async (system, userText) => {
        if (AI_PROVIDER === 'claude-cli') {
            try {
                const { data } = await axios.post(`${bridgeUrl}/run`, {
                    system, prompt: userText, ...(ANALYSIS_MODEL ? { model: ANALYSIS_MODEL } : {}),
                }, {
                    headers: { 'x-bridge-secret': bridgeSecret, 'Content-Type': 'application/json' },
                    // A little over the bridge's own 150s limit, so its explanation
                    // arrives instead of this side giving up first.
                    timeout: 170000,
                })
                return { summary: data.summary, model: data.model }
            } catch (e) {
                // Re-thrown WITHOUT the axios response attached: the route's catch block
                // appends "check the API key" to 400/401/403 errors, which is wrong advice
                // here -- the bridge's own message says what to do.
                const reason = e?.response?.data?.error
                const unreachable = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET'].includes(e?.code)
                throw new Error(unreachable
                    ? `The Claude bridge is not reachable at ${bridgeUrl}. Start it with ./tradenote.sh start, or run: node scripts/claude-bridge.mjs`
                    : e?.response?.status === 401
                        ? 'The Claude bridge rejected the secret. CLAUDE_BRIDGE_SECRET differs between .env and the running bridge; restart the bridge.'
                        : `Claude bridge: ${reason || e.message}`)
            }
        }
        if (AI_PROVIDER === 'anthropic') {
            const msg = await anthropic.messages.create({
                model: ANALYSIS_MODEL,
                max_tokens: 16000,
                output_config: { effort: 'medium' },
                system,
                messages: [{ role: 'user', content: userText }],
            })
            if (msg.stop_reason === 'refusal') return { summary: null, refused: true, model: msg.model }
            const summary = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
            return { summary, model: msg.model }
        }

        // Gemini: the system prompt is its own top-level field, not a message.
        // "This model is currently experiencing high demand" is a 503 (429 when rate
        // limited) on that one model; the next model in GEMINI_MODELS usually still
        // answers, so try them in order instead of failing the analysis outright.
        if (AI_PROVIDER === 'groq') {
            let lastErr
            for (const model of GEMINI_MODELS) {   // same ordered list: ANALYSIS_MODEL then fallbacks
                try {
                    const { data } = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
                        model,
                        messages: [{ role: 'system', content: system }, { role: 'user', content: userText }],
                        max_tokens: 8192, temperature: 0.4, reasoning_format: 'hidden',
                    }, { headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 120000 })
                    const choice = (data.choices || [])[0]
                    if (choice && choice.finish_reason === 'content_filter') return { summary: null, refused: true, model }
                    return { summary: stripThinking(choice && choice.message && choice.message.content), model }
                } catch (e) {
                    const status = e?.response?.status
                    if (![429, 503, 404].includes(status)) throw e
                    console.warn(` -> Groq ${model} unavailable (${status}); trying the next model`)
                    lastErr = e
                }
            }
            throw lastErr
        }

        let lastErr
        for (const model of GEMINI_MODELS) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
                const { data } = await axios.post(url, {
                    systemInstruction: { parts: [{ text: system }] },
                    contents: [{ role: 'user', parts: [{ text: userText }] }],
                    // Room for the model's thinking tokens, which count against this limit.
                    generationConfig: { maxOutputTokens: 16384, temperature: 0.4 },
                }, {
                    headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' },
                    timeout: 120000,
                })
                const cand = (data.candidates || [])[0]
                // SAFETY / RECITATION means the model declined; surface it the same way a
                // Claude refusal is surfaced instead of returning a confusing empty string.
                if (cand && cand.finishReason && !['STOP', 'MAX_TOKENS'].includes(cand.finishReason)) {
                    return { summary: null, refused: true, model }
                }
                const summary = ((cand && cand.content && cand.content.parts) || [])
                    .map(p => p.text).filter(Boolean).join('\n').trim()
                return { summary, model }
            } catch (e) {
                const status = e?.response?.status
                if (status !== 503 && status !== 429) throw e
                console.warn(` -> Gemini ${model} busy (${status}); trying the next model`)
                lastErr = e
            }
        }
        throw lastErr
    }

    /**
     * Split the journal into the two things it actually contains, because they
     * are different evidence and get used differently:
     *
     *   notes          per-day / per-trade commentary -- what it felt like AT the
     *                  time, written in the heat of it.
     *   weeklyReviews  the week summary plus the reflection written afterwards --
     *                  what the trader concluded once the week was over.
     *
     * Previously everything was flattened into one list keyed only by date, with
     * `tradeId` dropped, so a weekly review was indistinguishable from a passing
     * remark about a single trade -- and the reflection was never fetched at all.
     * Worse, the combined list was truncated to the last 15 entries, so day notes
     * could push the weekly reviews out entirely.
     */
    const shapeJournal = (raw, tz, limit = 15) => {
        const dateOf = (n) => (n.dateUnix
            ? new Date(n.dateUnix * 1000).toLocaleDateString('en-CA', { timeZone: tz })
            : null)
        const hasText = (v) => !!(v && String(v).trim())

        const weeklyReviews = raw
            .filter((n) => n.tradeId === 'week' && (hasText(n.note) || hasText(n.reflection)))
            .sort((a, b) => (b.dateUnix || 0) - (a.dateUnix || 0))
            .slice(0, limit)
            .map((n) => ({
                weekStarting: dateOf(n),
                summary: n.note || null,
                reflection: n.reflection || null,
                // Whether the trader actually closed the loop on that week.
                reviewed: !!n.checkRead,
                reflectionWritten: !!n.checkReflected,
            }))

        const notes = raw
            .filter((n) => n.tradeId !== 'week' && (hasText(n.note) || hasText(n.reason)))
            .slice(-limit)
            .reverse()
            .map((n) => ({
                date: dateOf(n),
                scope: n.tradeId === 'day' ? 'day' : 'trade',
                reason: n.reason || null,
                note: n.note || null,
            }))

        return { notes, weeklyReviews }
    }

    /* Diary entries, as plain text.
     *
     * Stored as Quill HTML. Handed to a model verbatim, the tags are noise it has
     * to spend attention parsing, and <br>/</p> boundaries carry the line breaks
     * that make a diary readable -- so those become newlines rather than being
     * stripped to a single run-on paragraph. */
    const htmlToText = (html) => String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/\n{3,}/g, '\n\n')
        .trim()

    const shapeDiaries = (raw, tz, limit = 15) => raw
        .filter((d) => htmlToText(d.diary))
        .sort((a, b) => (b.dateUnix || 0) - (a.dateUnix || 0))
        .slice(0, limit)
        .map((d) => ({
            date: d.dateUnix ? new Date(d.dateUnix * 1000).toLocaleDateString('en-CA', { timeZone: tz }) : null,
            entry: htmlToText(d.diary),
        }))

    /* Entry reviews, trimmed to what a coach would actually use.
     *
     * Deliberately not the raw rows: prices and pip distances are already in the
     * trade statistics, and repeating them here would spend context re-stating
     * numbers the model has. What is unique to this record is the trader's own
     * judgement at the moment of entry, so that is what survives. */
    const shapeEntryReviews = (raw, tz, limit = 40) => raw
        .sort((a, b) => (b.dateUnix || 0) - (a.dateUnix || 0))
        .slice(0, limit)
        .map((r) => ({
            date: r.dateUnix ? new Date(r.dateUnix * 1000).toLocaleDateString('en-CA', { timeZone: tz }) : null,
            symbol: r.symbol || null,
            side: r.side || null,
            lot: r.lot ?? null,
            hasStopLoss: !!r.hasSl,
            hasTakeProfit: !!r.hasTp,
            stopsAcceptable: !!r.tpSlAcceptable,
            positionQuality: r.positionQuality || null,
            oversized: !!r.oversized,
            logicStillValid: !!r.logicValid,
            emotion: r.entryEmotion || null,
            // 1 = no urge, 10 = desperate to win it back.
            revengeUrge: r.revengeScore ?? null,
            reasoning: r.entryReasoning || null,
        }))

    app.get('/api/analysis/behavior', requireAuth, async (req, res) => {
        try {
            const tz = req.query.tz || process.env.TRADENOTE_TZ || 'UTC'
            const fromUnix = isoToUnix(req.query.from, tz)
            const toUnix = isoToUnix(req.query.to, tz)
            // `account` scopes every number to one account profile (see
            // fetchDayDocs). Absent, it answers for all of them, which is what a
            // caller that predates account profiles gets.
            const days = await fetchDayDocs({ fromUnix, toUnix, userId: req.tradenoteUserId, account: req.query.account })
            const trades = flattenTrades(days)
            const stats = computeStats(trades, tz)
            const patterns = findBehaviorPatterns(trades, { revengeWindowMinutes: 15, tz, overtradeLotCap: Number(process.env.OVERTRADE_LOT_CAP) || 0.1 })

            // Fingerprint of the underlying data (day count + most recent write),
            // so the client can cache this result and skip re-running until an
            // order actually changes. Matches /api/analysis/fingerprint.
            const fpCount = days.length
            const fpLastUpdate = days.reduce((m, d) => Math.max(m, d._updated_at ? new Date(d._updated_at).getTime() : 0), 0)
            const fingerprint = `${fpCount}:${fpLastUpdate}`

            // Recent journal notes so the user can eyeball behavior vs. commentary
            let notes = []
            let weeklyReviews = []
            try {
                const raw = await fetchNotes({ fromUnix, toUnix, userId: req.tradenoteUserId })
                const shaped = shapeJournal(raw, tz)
                notes = shaped.notes
                weeklyReviews = shaped.weeklyReviews
            } catch (e) { /* notes are optional */ }

            let diaries = []
            let entryReviews = []
            try {
                diaries = shapeDiaries(await fetchDiaries({ fromUnix, toUnix, userId: req.tradenoteUserId }), tz)
            } catch (e) { /* the diaries collection may not exist yet */ }
            try {
                entryReviews = shapeEntryReviews(await fetchEntryReviews({ fromUnix, toUnix, userId: req.tradenoteUserId }), tz)
            } catch (e) { /* optional, same */ }

            res.status(200).json({
                range: { from: req.query.from || null, to: req.query.to || null },
                timezone: tz,
                meta: { fingerprint },
                stats,
                patterns,
                derived: deriveMetrics(stats, patterns),
                daily: computeDailyBreakdown(trades, tz), // per-day P&L: plan target vs reality
                notes,
                weeklyReviews,
                diaries,
                entryReviews,
            })
        } catch (error) {
            console.error(' -> Behavior analysis error', error)
            res.status(500).send({ error: String(error?.message || error) })
        }
    });

    /**********************************************
     * GET /api/analysis/fingerprint?from=&to=
     * Cheap signature of the trade data so the client can reuse a cached
     * analysis until an order changes. Returns { fingerprint: "count:lastUpdate" }.
     **********************************************/
    app.get('/api/analysis/fingerprint', requireAuth, async (req, res) => {
        try {
            // Same tz resolution as the analysis routes, or the fingerprint would
            // cover a different set of days than the result it is meant to guard,
            // and the cache would go stale (or refresh) at the wrong moments.
            const tz = req.query.tz || process.env.TRADENOTE_TZ || 'UTC'
            const fromUnix = isoToUnix(req.query.from, tz)
            const toUnix = isoToUnix(req.query.to, tz)
            const fp = await fetchTradesFingerprint({ fromUnix, toUnix, userId: req.tradenoteUserId, account: req.query.account })
            res.status(200).json({ fingerprint: `${fp.count}:${fp.lastUpdate}` })
        } catch (error) {
            console.error(' -> Fingerprint error', error)
            res.status(500).send({ error: String(error?.message || error) })
        }
    });

    /**********************************************
     * GET /api/analysis/ai-summary?from=&to=&tz=
     * The configured LLM (Claude or Gemini) reads the same computed stats +
     * behavioral flags and writes a
     * natural-language analysis. Optional: disabled (200 {disabled:true}) when
     * no provider key is set, so the client falls back to its rule-based summary.
     * Returns { summary, fingerprint, model, provider } on success.
     **********************************************/
    app.get('/api/analysis/ai-summary', requireAuth, async (req, res) => {
        try {
            if (!AI_PROVIDER) {
                // An explicit AI_PROVIDER whose key is missing is reported as
                // exactly that, rather than "no key" -- otherwise the one case
                // where a key IS present reads as though none were.
                const want = (process.env.AI_PROVIDER || '').toLowerCase()
                const reason = want
                    ? `AI_PROVIDER=${want} but its ${want === 'claude-cli' ? 'CLAUDE_BRIDGE_SECRET' : 'key'} is not set on the server`
                    : 'No AI provider on the server — set ANTHROPIC_API_KEY, GEMINI_API_KEY or GROQ_API_KEY, or AI_PROVIDER=claude-cli with CLAUDE_BRIDGE_SECRET'
                return res.status(200).json({ disabled: true, reason })
            }
            const tz = req.query.tz || process.env.TRADENOTE_TZ || 'UTC'
            const fromUnix = isoToUnix(req.query.from, tz)
            const toUnix = isoToUnix(req.query.to, tz)
            // `account` scopes every number to one account profile (see
            // fetchDayDocs). Absent, it answers for all of them, which is what a
            // caller that predates account profiles gets.
            const days = await fetchDayDocs({ fromUnix, toUnix, userId: req.tradenoteUserId, account: req.query.account })
            const trades = flattenTrades(days)
            const stats = computeStats(trades, tz)
            const patterns = findBehaviorPatterns(trades, { revengeWindowMinutes: 15, tz, overtradeLotCap: Number(process.env.OVERTRADE_LOT_CAP) || 0.1 })

            const fpCount = days.length
            const fpLastUpdate = days.reduce((m, d) => Math.max(m, d._updated_at ? new Date(d._updated_at).getTime() : 0), 0)
            const fingerprint = `${fpCount}:${fpLastUpdate}`

            if (!stats.trades) {
                return res.status(200).json({ summary: 'No trades in the selected period — nothing to analyze yet.', fingerprint })
            }

            let notes = []
            let weeklyReviews = []
            try {
                const raw = await fetchNotes({ fromUnix, toUnix, userId: req.tradenoteUserId })
                // Dates are formatted in the TRADE timezone, not UTC: toISOString()
                // would label a Bangkok-evening note with the previous day, so the
                // model would tie a reflection to the wrong trading day.
                const shaped = shapeJournal(raw, tz)
                notes = shaped.notes
                weeklyReviews = shaped.weeklyReviews
            } catch (e) { /* notes optional */ }

            let diaries = []
            let entryReviews = []
            try {
                diaries = shapeDiaries(await fetchDiaries({ fromUnix, toUnix, userId: req.tradenoteUserId }), tz)
            } catch (e) { /* the diaries collection may not exist yet */ }
            try {
                entryReviews = shapeEntryReviews(await fetchEntryReviews({ fromUnix, toUnix, userId: req.tradenoteUserId }), tz)
            } catch (e) { /* optional, same */ }

            const payload = { range: { from: req.query.from || null, to: req.query.to || null }, timezone: tz, stats, patterns, derived: deriveMetrics(stats, patterns), daily: computeDailyBreakdown(trades, tz), notes, weeklyReviews, diaries, entryReviews }
            // daily = the same per-day rows the Analysis page's trading calendar shows, so the
            // model can point at specific good/bad days the trader can see on that calendar.
            // The instructions live in mcp-server/skills/behavior-coach.mjs, where they
            // can be tested and where the output language is a parameter. Plain text,
            // not Markdown, is still the contract: the card has no Markdown parser.
            const lang = normalizeLang(req.query.lang)
            const system = buildSystemPrompt({ lang })

            const userText = `Here is my trading data. Write the behavior analysis.\n\n${JSON.stringify(payload, null, 2)}`
            const out = await runAnalysisModel(system, userText)
            if (out.refused) {
                return res.status(200).json({ summary: null, refused: true, fingerprint })
            }
            res.status(200).json({ summary: out.summary, fingerprint, model: out.model, provider: AI_PROVIDER, lang, headings: headingsFor(lang) })
        } catch (error) {
            // Providers put the useful part in the response body; the bare axios
            // message ("Request failed with status code 400") says nothing about
            // an invalid key, which is the most likely cause here.
            const apiMsg = error?.response?.data?.error?.message
                || error?.response?.data?.error
                || error?.error?.message
            const status = error?.response?.status || error?.status
            let msg = String(apiMsg || error?.message || error)
            if (status === 400 || status === 401 || status === 403) {
                msg += ` (${AI_PROVIDER} rejected the request — check the API key`
                    + (AI_PROVIDER === 'gemini' ? '; Gemini keys from aistudio.google.com start with "AIza"' : '')
                    + ')'
            }
            console.error(' -> AI summary error', status || '', msg)
            res.status(500).send({ error: msg })
        }
    });

    /**********************************************
     * POST /api/analysis/week-reflection  { weekStart, tz }
     * Diary's week card: checks the reflection the trader actually wrote for
     * ONE week against that week's own numbers, and PERSISTS the verdict onto
     * that week's `notes` record (aiAnalysis / aiAnalysisAt) so it survives a
     * reload instead of being re-run every time the card is opened.
     * weekStart is the ISO-week start (Monday) in unix seconds, trade tz --
     * the same value Diary.vue already computes via weekStartOf().
     **********************************************/
    app.post('/api/analysis/week-reflection', requireAuth, async (req, res) => {
        try {
            if (!AI_PROVIDER) {
                const want = (process.env.AI_PROVIDER || '').toLowerCase()
                const reason = want
                    ? `AI_PROVIDER=${want} but its key is not set on the server`
                    : 'No AI key on the server — set ANTHROPIC_API_KEY, GEMINI_API_KEY or GROQ_API_KEY'
                return res.status(200).json({ disabled: true, reason })
            }
            const weekStart = Number(req.body.weekStart)
            if (!Number.isFinite(weekStart)) {
                return res.status(400).send({ error: 'weekStart (unix seconds) is required' })
            }
            const tz = req.body.tz || process.env.TRADENOTE_TZ || 'UTC'
            const weekEnd = weekStart + 7 * 86400

            // The week's own note is both the source of the reflection and the
            // record the verdict gets written back onto -- fetch it with the
            // master key since this route only has the session's user id, not a
            // browser-side Parse.User.current() session to query as.
            const noteQuery = new ParseNode.Query(ParseNode.Object.extend('notes'))
            // req.tradenoteUserId, like the day fetch below -- currentUser is a
            // module-level value this process mutates per request, so two
            // overlapping requests can read each other's user.
            noteQuery.equalTo('user', { __type: 'Pointer', className: '_User', objectId: req.tradenoteUserId })
            noteQuery.equalTo('tradeId', 'week')
            noteQuery.equalTo('dateUnix', weekStart)
            const weekNote = await noteQuery.first({ useMasterKey: true })
            const reflection = ((weekNote && weekNote.get('reflection')) || '').trim()
            if (!reflection) {
                return res.status(400).send({ error: 'Write a reflection for this week before analyzing it.' })
            }

            const days = await fetchDayDocs({ fromUnix: weekStart, toUnix: weekEnd, userId: req.tradenoteUserId, account: req.body.account })
            const trades = flattenTrades(days)
            const stats = computeStats(trades, tz)
            const patterns = findBehaviorPatterns(trades, { revengeWindowMinutes: 15, tz, overtradeLotCap: Number(process.env.OVERTRADE_LOT_CAP) || 0.1 })

            if (!stats.trades) {
                return res.status(200).json({ summary: 'No trades landed this week — nothing to check the reflection against.' })
            }

            const weekStarting = new Date(weekStart * 1000).toLocaleDateString('en-CA', { timeZone: tz })
            const payload = { weekStarting, stats, patterns, reflection, summary: (weekNote.get('note') || null) }

            const system = [
                'You are a trading-performance coach reviewing ONE week for a trader you already coach.',
                'You are given that week\'s computed statistics, behavioural flags, and the reflection the trader wrote',
                'about it afterwards ("reflection" in the JSON -- their own words, written after the week closed).',
                '',
                'Your job is to check the reflection against what the numbers actually show. Ground every claim in the',
                'numbers given, never invent data, and say plainly where the reflection holds up and where it does not --',
                'a reflection that ignores or contradicts what the data shows is the single most useful thing to call out.',
                'Be concise, specific and direct.',
                '',
                'FORMAT: plain text only. No Markdown. Do not use asterisks, underscores, backticks or hash marks anywhere.',
                'Reply using EXACTLY this skeleton, keeping all three headings, each alone on its line, spelled exactly:',
                '',
                'Verdict',
                '<one or two sentences on how well the reflection matches reality>',
                '',
                'What the reflection got right',
                '- <point>',
                '',
                'What it missed',
                '- <point>',
                '- <point>',
                '',
                'Every bullet must sit under one of those headings. Do not restate the raw JSON.',
            ].join('\n')
            const userText = `Here is one week of my trading data and the reflection I wrote about it afterwards. Check it against reality.\n\n${JSON.stringify(payload, null, 2)}`

            const out = await runAnalysisModel(system, userText)
            if (out.refused || !out.summary) {
                return res.status(200).json({ summary: null, refused: true })
            }

            weekNote.set('aiAnalysis', out.summary)
            weekNote.set('aiAnalysisAt', new Date())
            await weekNote.save(null, { useMasterKey: true })

            res.status(200).json({ summary: out.summary, analyzedAt: weekNote.get('aiAnalysisAt'), model: out.model, provider: AI_PROVIDER })
        } catch (error) {
            const apiMsg = error?.response?.data?.error?.message
                || error?.response?.data?.error
                || error?.error?.message
            const status = error?.response?.status || error?.status
            let msg = String(apiMsg || error?.message || error)
            if (status === 400 || status === 401 || status === 403) {
                msg += ` (${AI_PROVIDER} rejected the request — check the API key`
                    + (AI_PROVIDER === 'gemini' ? '; Gemini keys from aistudio.google.com start with "AIza"' : '')
                    + ')'
            }
            console.error(' -> Week reflection analysis error', status || '', msg)
            res.status(500).send({ error: msg })
        }
    });

    /**********************************************
     * Day journal chat (History page). One `dayChats` record per user + trade-tz day
     * (dateUnix = start of day in the trade tz, as the day cards use) holding
     * messages [{ role: 'user'|'ai', text, images: [{ url, key }], kind?, at }].
     *   GET  /api/daychat?dateUnix=           -> { messages }
     *   POST /api/daychat { dateUnix, tz, account?, action: 'send'|'summary', text?, images?: [dataURL] }
     * 'send' stores the trader's message (charts go to R2), then the coach replies;
     * 'summary' appends an end-of-day summary. A vision model is used whatever
     * AI_PROVIDER is, because the reply has to see the chart images (the Claude
     * bridge is text-only and unreachable from Render): Groq when GROQ_API_KEY is
     * set, else Gemini. A failed model call keeps the trader's message and returns aiError.
     **********************************************/
    // Gemini Flash reads charts better than Groq's 27B vision models, so it goes first;
    // Groq is the fallback (and the only one when there is no Gemini key).
    // DAYCHAT_MODELS overrides the list: "gemini:<model>" or "groq:<model>", tried in order.
    const DAYCHAT_CHAIN = (process.env.DAYCHAT_MODELS
        ? process.env.DAYCHAT_MODELS.split(',').map((x) => x.trim()).filter(Boolean)
        : [...(geminiKey ? ['gemini:gemini-flash-latest', 'gemini:gemini-flash-lite-latest'] : []),
            ...(groqKey ? ['groq:qwen/qwen3.8-27b', 'groq:qwen/qwen3.6-27b'] : [])])
        .map((x) => { const i = x.indexOf(':'); return { provider: x.slice(0, i), model: x.slice(i + 1) } })
        .filter((x) => (x.provider === 'gemini' && geminiKey) || (x.provider === 'groq' && groqKey))
    const DAYCHAT_PROVIDER = DAYCHAT_CHAIN.length ? DAYCHAT_CHAIN.map((x) => x.provider).join('>') : null
    const dayChatModel = async (system, history) => {
        let lastErr = 'no model configured'
        for (const { provider, model } of DAYCHAT_CHAIN) {
            try {
                if (provider === 'groq') {
                    const { data } = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
                        model, messages: await toOpenAIMessages(system, history, fetchImageForModel),
                        max_tokens: 2048, temperature: 0.5, reasoning_format: 'hidden',
                    }, { headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 120000 })
                    const text = stripThinking(data.choices?.[0]?.message?.content)
                    if (text) return { text, model }
                    lastErr = `groq ${model}: no answer`
                    continue
                }
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
                const { data } = await axios.post(url, {
                    systemInstruction: { parts: [{ text: system }] },
                    contents: await toGeminiContents(history, fetchImageForModel),
                    generationConfig: { maxOutputTokens: 4096, temperature: 0.5 },
                }, { headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' }, timeout: 120000 })
                const cand = (data.candidates || [])[0]
                const text = ((cand && cand.content && cand.content.parts) || []).map((p) => p.text).filter(Boolean).join('\n').trim()
                if (text) return { text, model }
                lastErr = `gemini ${model}: no answer` + (cand && cand.finishReason ? ` (${cand.finishReason})` : '')
            } catch (e) {
                const d = e?.response?.data
                lastErr = `${provider} ${model}: ${d?.error?.message || d?.error || e.message}`
                // any failure (dead key, busy, model retired) moves on to the next entry
            }
        }
        return { error: lastErr }
    }
    const DAYCHAT_MAX_IMAGES_PER_MESSAGE = 4
    const dayChatQuery = (userId, dateUnix) => {
        const q = new ParseNode.Query(ParseNode.Object.extend('dayChats'))
        q.equalTo('user', { __type: 'Pointer', className: '_User', objectId: userId })
        q.equalTo('dateUnix', dateUnix)
        return q
    }
    const fetchImageForModel = async (url) => {
        try {
            if (url.startsWith('data:')) {
                const m = url.match(/^data:(.+);base64,(.*)$/)
                return m ? { mimeType: m[1], data: m[2] } : null
            }
            const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 })
            return { mimeType: r.headers['content-type'] || 'image/png', data: Buffer.from(r.data).toString('base64') }
        } catch { return null }
    }

    // Chat history list for the Journal chat page: one row per day that has messages.
    app.get('/api/daychat/list', requireAuth, async (req, res) => {
        try {
            const q = new ParseNode.Query(ParseNode.Object.extend('dayChats'))
            q.equalTo('user', { __type: 'Pointer', className: '_User', objectId: req.tradenoteUserId })
            q.descending('dateUnix')
            q.limit(1000)
            const rows = await q.find({ useMasterKey: true })
            res.json({
                chats: rows.map((c) => {
                    const msgs = c.get('messages') || []
                    const last = msgs[msgs.length - 1] || {}
                    const firstUser = msgs.find((m) => m.role === 'user' && m.text) || {}
                    return {
                        dateUnix: c.get('dateUnix'), count: msgs.length, lastAt: last.at || null,
                        title: (firstUser.text || (msgs.some((m) => (m.images || []).length) ? 'Chart' : '')).slice(0, 80),
                        hasSummary: msgs.some((m) => m.kind === 'summary'),
                    }
                }).filter((c) => c.count > 0),
            })
        } catch (e) {
            res.status(500).send({ error: e.message })
        }
    })

    app.get('/api/daychat', requireAuth, async (req, res) => {
        const dateUnix = Number(req.query.dateUnix)
        if (!Number.isFinite(dateUnix)) return res.status(400).send({ error: 'dateUnix is required' })
        try {
            const chat = await dayChatQuery(req.tradenoteUserId, dateUnix).first({ useMasterKey: true })
            res.json({ messages: (chat && chat.get('messages')) || [], aiEnabled: !!DAYCHAT_PROVIDER })
        } catch (e) {
            res.status(500).send({ error: e.message })
        }
    })

    const deleteDayChatImages = async (msgs) => {
        if (!r2Enabled) return
        for (const m of msgs) for (const img of m.images || []) {
            if (img.key && img.key.startsWith('daychat/')) {
                try { await r2Client.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: img.key })) } catch (e) { console.log(` -> daychat image delete failed: ${e.message}`) }
            }
        }
    }

    // Delete one day's whole conversation, or one message of it (?at=<message ISO time>).
    // Charts it carried are removed from R2 too.
    app.delete('/api/daychat', requireAuth, async (req, res) => {
        const dateUnix = Number(req.query.dateUnix)
        if (!Number.isFinite(dateUnix)) return res.status(400).send({ error: 'dateUnix is required' })
        try {
            const chat = await dayChatQuery(req.tradenoteUserId, dateUnix).first({ useMasterKey: true })
            if (!chat) return res.json({ messages: [] })
            const messages = chat.get('messages') || []
            if (req.query.at) {
                const i = messages.findIndex((m) => m.at === req.query.at)
                if (i < 0) return res.status(404).send({ error: 'Message not found' })
                const [gone] = messages.splice(i, 1)
                await deleteDayChatImages([gone])
                if (messages.length) {
                    chat.set('messages', messages)
                    await chat.save(null, { useMasterKey: true })
                    return res.json({ messages })
                }
            } else {
                await deleteDayChatImages(messages)
            }
            await chat.destroy({ useMasterKey: true })
            res.json({ messages: [] })
        } catch (e) {
            res.status(500).send({ error: e.message })
        }
    })

    app.post('/api/daychat', requireAuth, express.json({ limit: '30mb' }), async (req, res) => {
        const dateUnix = Number(req.body.dateUnix)
        const action = req.body.action === 'summary' ? 'summary' : 'send'
        const text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 8000) : ''
        const rawImages = Array.isArray(req.body.images) ? req.body.images.filter((x) => typeof x === 'string' && x.startsWith('data:image/')) : []
        if (!Number.isFinite(dateUnix)) return res.status(400).send({ error: 'dateUnix is required' })
        if (rawImages.length > DAYCHAT_MAX_IMAGES_PER_MESSAGE) return res.status(400).send({ error: `At most ${DAYCHAT_MAX_IMAGES_PER_MESSAGE} images per message` })
        if (action === 'send' && !text && !rawImages.length) return res.status(400).send({ error: 'Write something or attach a chart' })
        const tz = req.body.tz || process.env.TRADENOTE_TZ || 'UTC'
        // Optional plan + Monte Carlo figures (AI Trade Talk "Read my plan"): a small plain object, capped.
        const planContext = req.body.plan && typeof req.body.plan === 'object' && JSON.stringify(req.body.plan).length <= 4000 ? req.body.plan : null
        try {
            let chat = await dayChatQuery(req.tradenoteUserId, dateUnix).first({ useMasterKey: true })
            if (!chat) {
                chat = new (ParseNode.Object.extend('dayChats'))()
                chat.set('user', { __type: 'Pointer', className: '_User', objectId: req.tradenoteUserId })
                chat.set('dateUnix', dateUnix)
                const acl = new ParseNode.ACL()
                acl.setReadAccess(req.tradenoteUserId, true)
                acl.setWriteAccess(req.tradenoteUserId, true)
                chat.setACL(acl)
            }
            const messages = chat.get('messages') || []

            if (action === 'send') {
                const images = []
                for (const dataUrl of rawImages) {
                    const m = dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i)
                    if (!m) return res.status(400).send({ error: 'Invalid image' })
                    if (r2Enabled) {
                        const ext = (m[1].split('/')[1] || 'png').split('+')[0]
                        const key = `daychat/${req.tradenoteUserId}-${dateUnix}-${randomUUID()}.${ext}`
                        await r2Client.send(new PutObjectCommand({ Bucket: r2Bucket, Key: key, Body: Buffer.from(m[2], 'base64'), ContentType: m[1] }))
                        images.push({ url: `${r2PublicUrl}/${key}`, key })
                    } else {
                        images.push({ url: dataUrl })   // no R2: kept inline (the client shrinks images first)
                    }
                }
                messages.push({ role: 'user', text, images, at: new Date().toISOString() })
            }

            let aiError = null
            if (!DAYCHAT_PROVIDER) {
                aiError = 'AI is off: set GROQ_API_KEY or GEMINI_API_KEY on the server'
            } else if (messages.length) {
                const days = await fetchDayDocs({ fromUnix: dateUnix, toUnix: dateUnix + 86400, userId: req.tradenoteUserId, account: req.body.account })
                const day = new Date(dateUnix * 1000).toLocaleDateString('en-CA', { timeZone: tz })
                const system = buildDayCoachPrompt({ day, trades: shapeDayTrades(flattenTrades(days), tz), mode: action, plan: planContext })
                const history = action === 'summary' ? [...messages, { role: 'user', text: 'Summarize my day now.' }] : messages
                const out = await dayChatModel(system, history)
                if (out.text) {
                    messages.push({ role: 'ai', text: out.text, model: out.model, images: [], at: new Date().toISOString(), ...(action === 'summary' ? { kind: 'summary' } : {}) })
                } else {
                    aiError = out.error
                }
            }

            chat.set('messages', messages)
            await chat.save(null, { useMasterKey: true })
            res.json({ messages, aiError })
        } catch (e) {
            console.error(' -> daychat error', e.message)
            res.status(500).send({ error: e.message })
        }
    })

    /**********************************************
     * CLOUDFLARE R2 IMAGE STORAGE
     **********************************************/
    const bigJson = express.json({ limit: '30mb' })

    // Upload a base64 data URL to R2, return its public URL + object key.
    app.post("/api/uploadImage", bigJson, async (req, res) => {
        if (!r2Enabled) {
            // Let the client know R2 isn't configured so it can fall back to base64
            return res.status(200).send({ disabled: true })
        }
        try {
            const { base64, keyHint } = req.body
            if (!base64 || typeof base64 !== 'string') {
                return res.status(400).send({ error: 'Missing base64' })
            }
            const match = base64.match(/^data:(.+);base64,(.*)$/)
            if (!match) {
                return res.status(400).send({ error: 'Invalid base64 data URL' })
            }
            const contentType = match[1]
            const buffer = Buffer.from(match[2], 'base64')
            const ext = (contentType.split('/')[1] || 'png').split('+')[0]
            const safeHint = (keyHint || 'img').toString().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)
            const key = `screenshots/${safeHint}-${randomUUID()}.${ext}`

            await r2Client.send(new PutObjectCommand({
                Bucket: r2Bucket,
                Key: key,
                Body: buffer,
                ContentType: contentType
            }))

            res.status(200).send({ url: `${r2PublicUrl}/${key}`, key })
        } catch (error) {
            console.error("Error uploading to R2:", error.message)
            res.status(500).send({ error: error.message })
        }
    })

    // Delete an object from R2 by key.
    app.post("/api/deleteImage", express.json(), async (req, res) => {
        if (!r2Enabled) return res.status(200).send({ disabled: true })
        try {
            const { key } = req.body
            if (!key) return res.status(400).send({ error: 'Missing key' })
            await r2Client.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: key }))
            res.status(200).send({ ok: true })
        } catch (error) {
            console.error("Error deleting from R2:", error.message)
            res.status(500).send({ error: error.message })
        }
    })

    /* Result of the last successful schema provisioning in THIS process.
     *
     * The login page calls /api/updateSchemas before every sign-in, and it walks
     * all 13 classes and every one of their fields -- 218 round trips. Against a
     * Mongo container next door that was invisible; against Atlas each hop costs
     * ~50ms, so signing in stalled for ~15 seconds redoing work the server had
     * already done at boot.
     *
     * Cached per process rather than persisted, deliberately: a deploy that
     * changes requiredClasses.json starts a new process, so the next login
     * provisions the new fields exactly as before. SCHEMA_CACHE=off forces
     * every call through.
     */
    let schemaCache = null

    app.post("/api/updateSchemas", async (req, res) => {
        if (schemaCache && String(process.env.SCHEMA_CACHE || '').toLowerCase() !== 'off') {
            return res.send(schemaCache)
        }


        if (!process.env.STRIPE_SK || process.env.UPSERT_SCHEMA) {
            console.log("\nAPI : post update schema")

            let rawdata = fs.readFileSync('requiredClasses.json');
            let schemasJson = JSON.parse(rawdata);
            //console.log("schemasJson "+JSON.stringify(schemasJson))

            let existingSchema = []
            const getExistingSchema = await ParseNode.Schema.all()
            //console.log(" -> Get existing schema " + JSON.stringify(getExistingSchema))

            /* 1- Rename legacy names in mongoDB */
            const renameMongoDb = (param1, param2) => {
                return new Promise(async (resolve, reject) => {
                    console.log(" -> Renaming class " + param1 + " to " + param2)
                    MongoClient.connect(databaseURI).then(async (client) => {
                        console.log("  --> Connected to MongoDB")
                        const connect = client.db(tradenoteDatabase);
                        const allCollections = await connect.listCollections().toArray()
                        //console.log("allCollections "+JSON.stringify(allCollections))
                        let collectionExists = allCollections.filter(obj => obj.name == param1)
                        //console.log("  --> collectionExists "+collectionExists.length)
                        if (collectionExists.length > 0) {
                            const collection = connect.collection(param1);
                            collection.rename(param2).then(() => {
                                console.log(" -> Renamed class successfully");
                                resolve()
                            })
                        } else {
                            console.log(" -> Collection doesn't exist.")
                            resolve()
                        }

                    }).catch((err) => {
                        console.log(" -> Error renaming MongoDB class: " + err.Message);
                        reject()
                    })
                })
            }

            for (let i = 0; i < getExistingSchema.length; i++) {
                //console.log("Class name " + getExistingSchema[i].className)

                //we check for classes/collections that need to be renamed
                if (getExistingSchema[i].className == "setupsEntries" || getExistingSchema[i].className == "journals") {
                    let oldName = getExistingSchema[i].className
                    let newName

                    if (getExistingSchema[i].className == "setupsEntries") newName = "screenshots"
                    if (getExistingSchema[i].className == "journals") newName = "diaries"
                    if (getExistingSchema[i].className == "patternsMistakes") newName = "setups"

                    await renameMongoDb(oldName, newName)
                } else {
                    existingSchema.push(getExistingSchema[i].className)
                }
            }
            //console.log(" -> Existing Schema " + existingSchema)

            /* 2- Update or save new schemas in mongoDB */
            const updateSaveSchema = (param1, param2, param3) => {
                return new Promise((resolve, reject) => {
                    const mySchema = new ParseNode.Schema(param1);
                    if (param2[param3].type === "String") mySchema.addString(param3)
                    if (param2[param3].type === "Number") mySchema.addNumber(param3)
                    if (param2[param3].type === "Boolean") mySchema.addBoolean(param3)
                    if (param2[param3].type === "Date") mySchema.addDate(param3)
                    if (param2[param3].type === "File") mySchema.addFile(param3)
                    if (param2[param3].type === "GeoPoint") mySchema.addGeoPoint(param3)
                    if (param2[param3].type === "Polygon") mySchema.addPolygon(param3)
                    if (param2[param3].type === "Array") mySchema.addArray(param3)
                    if (param2[param3].type === "Object") mySchema.addObject(param3)
                    if (param2[param3].type === "Pointer") mySchema.addPointer(param3, param2[param3].targetClass)
                    if (param2[param3].type === "Relation") mySchema.addRelation(param3, param2[param3].targetClass)

                    //console.log("existing schema "+existingSchema)
                    //console.log("includes ? "+existingSchema.includes(className))

                    //If ParseNode (existing) schema includes the class name from required classes then update (just in case). Else add, and then add that class to existing schema array
                    if (existingSchema.includes(param1)) {
                        mySchema.update().then((result) => {
                            console.log("  --> Updating field " + param3)
                            //console.log(" -> Updated schema " + JSON.stringify(result))
                            resolve()
                        })
                    } else {
                        mySchema.save().then((result) => {
                            //console.log(" -> Save new schema " + JSON.stringify(result))
                            console.log("  --> Saving field " + param3)
                            existingSchema.push(param1) // Once saved, we update for the rest of the fields, so we need to push to existingSchema
                            //console.log(" -> Existing Schema " + existingSchema)
                            resolve()
                        })
                    }
                })
            }

            for (let i = 0; i < schemasJson.length; i++) {
                //console.log("el " + schemasJson[i].className)
                let className = schemasJson[i].className
                console.log(" -> Upsert class/collection " + className + " in ParseNode Schema")
                let obj = schemasJson[i].fields
                for (const key of Object.keys(obj)) {
                    //console.log(key, obj[key]);
                    if (key != "objectId" && key != "updatedAt" && key != "createdAt" && key != "ACL") {
                        //console.log(" -> Key " + key)
                        await updateSaveSchema(className, obj, key)
                    }

                }
            }

            schemaCache = { "existingSchema": existingSchema }
            res.send(schemaCache)
        } else {
            res.status(200).send('OK');
        }

    })

    

    
    app.use(express.json({ limit: '30mb' }));

    let allUsers
    const getAllUsers = async () => {
        console.log(" -> Getting all users")
        return new Promise(async (resolve, reject) => {
            const parseObject = ParseNode.Object.extend("_User");
            const query = new ParseNode.Query(parseObject);
            const results = await query.find({ useMasterKey: true });
            allUsers = JSON.parse(JSON.stringify(results))
            resolve()
        })
    }

    /* Only a non-empty key equal to a user's own TradeNote API key (Settings -> API
     * Keys) counts. This used to answer -1 when nothing matched -- and -1 is truthy,
     * so EVERY request passed, with any key or none, as whichever user the previous
     * request had left in currentUser. requireAuth hands any request carrying an
     * api-key to this check, so that also opened the journal, the live positions
     * and the notes to anyone who sent `api-key: x`. The provider check keeps a
     * third-party key stored on the user (Polygon, Databento) from logging in. */
    const validateApiKey = async (req, res, next) => {
        const targetKey = String(req.headers['api-key'] || req.query['api-key'] || '')
        if (targetKey) {
            await getAllUsers()
            for (const user of Object.values(allUsers)) {
                const apis = Array.isArray(user.apis) ? user.apis : []
                if (apis.some((a) => a && a.provider === 'tradeNote' && a.key && a.key === targetKey)) {
                    currentUser.value = user
                    console.log(" -> Valid api key found :)")
                    return next()
                }
            }
        }
        console.log(" -> Invalid api key")
        return res.status(401).send({ error: 'Invalid API key' })
    }

    /* One import at a time, process-wide.
     *
     * useImportTrades/useUploadTrades are frontend modules running server-side
     * here, and they stage the whole import in module-level reactives
     * (trades/executions/blotter/pAndL in src/stores/globals.js) plus the
     * per-request currentUser. Two overlapping POSTs therefore do not import two
     * days -- they interleave in one set of globals, and whichever finishes last
     * writes a mixture.
     *
     * This is not hypothetical: mt5_live.py fires trigger_journal_sync() the
     * moment a balance moves, which can land on top of the once-a-minute
     * scheduled run. Until day documents were per account, destroy-then-create
     * hid it as "one account wins"; now both accounts write, and the interleaving
     * would decide which account's trades land in which document.
     *
     * A promise chain, not a lock with retries: the caller is a sync that wants
     * its data stored, so waiting a few seconds is the right answer and failing
     * fast is not. */
    let importChain = Promise.resolve()
    const serialiseImport = (work) => {
        const run = importChain.then(work, work)
        // Keep the chain alive regardless of outcome; each caller still sees its own
        // rejection through `run`.
        importChain = run.then(() => undefined, () => undefined)
        return run
    }

    /* MT5 accounts allowed to push data, per user: `_User.allowedSyncAccounts`,
     * labels in the same `<login>@<server>` form every trade is stamped with.
     *
     * The api key says WHO is sending; this says WHICH ACCOUNT they may send. A
     * terminal can be logged into any account, and without this a sync run on the
     * wrong login -- or anyone holding the key -- would write that account's trades,
     * balance and live positions into the journal as a new profile.
     *
     * Fails closed: no list, no sync. The list is edited only from Settings (a
     * logged-in browser session saving its own user); nothing reachable with just
     * the api key can add to it. */
    const syncLabel = (login, server) => (login && server ? `${login}@${server}` : '')
    const allowedSyncAccounts = (user) =>
        Array.isArray(user && user.allowedSyncAccounts) ? user.allowedSyncAccounts : []
    const refuseAccount = (res, label) => {
        console.log(` -> Refused sync for account ${label || '(none given)'}: not in allowedSyncAccounts`)
        return res.status(403).send({
            error: 'account not allowed to sync',
            account: label || null,
            hint: 'Add this account in TradeNote: Settings -> MT5 accounts allowed to sync',
        })
    }

    // Lets the sync check before it sends anything, and say why clearly. Answers
    // only for the account asked about -- the list itself is not handed out.
    app.get('/api/mt5/allowed', validateApiKey, (req, res) => {
        const label = String(req.query.account || '')
        res.send({ account: label, allowed: !!label && allowedSyncAccounts(currentUser.value).includes(label) })
    })

    /* The newest trade TradeNote holds for one account (unix seconds, or null).
     *
     * The sync uses it to size its catch-up: after a machine was off for days, the
     * gap to refill starts where THIS database stops, which only the database knows
     * -- a state file on the terminal's machine cannot (a fresh machine has none).
     * Looks at the newest few day documents because a trade is filed under the day
     * it OPENED, so a later day can hold an earlier exit than the day before it. */
    app.get('/api/mt5/last-trade', validateApiKey, async (req, res) => {
        const label = String(req.query.account || '')
        const user = currentUser.value
        if (!label || !allowedSyncAccounts(user).includes(label)) return refuseAccount(res, label)
        try {
            const q = new ParseNode.Query('trades')
            q.equalTo('user', { __type: 'Pointer', className: '_User', objectId: user.objectId })
            q.equalTo('account', label)
            q.descending('dateUnix')
            q.limit(3)
            let last = null
            for (const day of await q.find({ useMasterKey: true })) {
                for (const t of day.get('trades') || []) {
                    const ts = Math.max(Number(t.exitTime) || 0, Number(t.entryTime) || 0)
                    if (ts > (last || 0)) last = ts
                }
            }
            res.send({ account: label, lastTradeUnix: last })
        } catch (error) {
            console.error('last-trade lookup error', error.message)
            res.status(500).send({ error: 'lookup failed' })
        }
    })

    app.post('/api/trades', validateApiKey, async (req, res) => {
        // Taken now: currentUser is module state that the next request replaces,
        // and the import below may wait in the queue behind other requests.
        const allowed = allowedSyncAccounts(currentUser.value)
        return serialiseImport(async () => {
        const data = req.body;
        try {
            if (data && !data.data.length > 0) {
                res.status(200).send(" -> No trades to import");
            }
            else {

                uploadMfePrices.value = data.uploadMfePrices

                //console.log(" uploadMfePrices "+uploadMfePrices.value)
                // Call the function from addTrades.js

                await useGetTimeZone()
                await useGetExistingTradesArray("api", ParseNode)
                await useImportTrades(data.data, "api", data.selectedBroker, ParseNode)
                // Judged on the accounts IN the parsed file, not on anything the
                // caller claims about it, and before a single document is written.
                const staged = useStagedImportAccounts()
                const refused = staged.filter((label) => !allowed.includes(label))
                if (!staged.length || refused.length) {
                    useDiscardStagedImport()
                    return refuseAccount(res, refused[0] || '')
                }
                await useUploadTrades("api", ParseNode)
                // Orders placed from TradeNote: attach their reason/setup now that the trade exists.
                await linkFilledOrders(currentUser.value.objectId).catch((e) => console.error(' -> order link error', e.message))

                // Tell every open page the journal moved, so they re-fetch now
                // instead of on their next timer tick.
                bumpJournal('trades imported')

                res.status(200).send(" -> Saved Trades to ParseNode DB");
            }
        } catch (error) {
            console.error(error);
            useDiscardStagedImport()
            res.status(500).send({ error: 'Error creating executions' });
        }
        })
    });

    /**********************************************
     * GOOGLE SHEET JOURNAL SYNC (one manual trade per edited row)
     *
     * Pushed by an Apps Script onEdit trigger bound to the user's own Sheet --
     * see mt5-sync/google-apps-script/sheets-webhook.gs. TradeNote never calls out
     * to Google in either direction; the Sheet calls us. Auth reuses the same
     * api-key already in Settings -> API Keys (validateApiKey matches any entry
     * in _User.apis regardless of provider, so no new secret exists for this).
     *
     * Runs through the SAME serialiseImport chain as /api/trades: useBuildManualTrades
     * (inside useSaveSheetTrade) mutates the identical shared globals, and a sheet
     * edit landing mid-sync must queue behind it rather than race it.
     **********************************************/
    app.post('/api/sheets-webhook', validateApiKey, async (req, res) => serialiseImport(async () => {
        const b = req.body || {}
        const required = ['date', 'pair', 'side', 'entryPrice', 'resultAmount', 'row']
        const missing = required.filter((k) => b[k] === undefined || b[k] === null || b[k] === '')
        if (missing.length) {
            return res.status(400).send({ error: `Missing field(s): ${missing.join(', ')}` })
        }
        try {
            const tz = currentUser.value.timeZone || process.env.TRADENOTE_TZ || 'UTC'
            const ts = isoToUnix(b.date, tz)
            if (ts === undefined) return res.status(400).send({ error: 'Could not parse date' })
            const dateUnix = dayjs.unix(ts).tz(tz).startOf('day').unix()
            const sheetRowId = `${b.sheetId || 'sheet'}:${b.row}`
            const account = currentUser.value.activeAccount || 'Manual'

            await useEnsureAccountRegistered(ParseNode, account)
            const tagId = await useEnsureTechniqueTag(ParseNode, b.technique)

            const resultAmount = Number(b.resultAmount)
            // Win -> the TP price is the more plausible exit; loss -> the SL price.
            // Display only (see useSaveSheetTrade) -- the $ figure above is what
            // actually drives every stat, not this.
            const exitPriceHint = resultAmount >= 0
                ? (b.takeProfitPrice ?? b.stopLossPrice ?? b.entryPrice)
                : (b.stopLossPrice ?? b.takeProfitPrice ?? b.entryPrice)

            const noteParts = []
            if (b.technique) noteParts.push(`Technique: ${b.technique}`)
            if (b.stopLossPrice != null) noteParts.push(`SL: ${b.stopLossPrice}`)
            if (b.note) noteParts.push(b.note)

            const saved = await useSaveSheetTrade(ParseNode, {
                account, dateUnix, tz,
                side: b.side, symbol: b.pair, lot: b.lot || 0.01,
                entryPrice: b.entryPrice, exitPriceHint, resultAmount,
                note: noteParts.join(' | '), sheetRowId,
            })

            if (tagId && saved.tradeId) {
                await useAssignTag(ParseNode, { tradeId: saved.tradeId, dateUnix: saved.dateUnix, account, tagId })
            }

            bumpJournal('sheet row synced')
            res.status(200).send({ ok: true, dateUnix: saved.dateUnix, tradeId: saved.tradeId })
        } catch (error) {
            console.error(' -> Sheets webhook error', error)
            res.status(500).send({ error: error.message })
        }
    }));

    /**********************************************
     * ACCOUNT SNAPSHOT (MT5 balance / deposit / withdrawal)
     * The sync posts the live account figures here each run; stored on the user
     * as `mt5Accounts` (array, upserted by login) so the Dashboard can show
     * broker, account number, balance, deposits and withdrawals.
     **********************************************/
    /**********************************************
     * LIVE MT5 STATE (open positions / equity)
     *
     * Deliberately IN-MEMORY ONLY -- never written to MongoDB. This is a tick-rate
     * feed (~1/s): persisting it would add millions of rows a week to describe a
     * state that is worthless one second later, and the durable record of what
     * happened is already the per-minute journal sync. If the process restarts the
     * feed simply repopulates on the agent's next push.
     *
     * The MetaTrader5 Python package binds to the terminal's DLL, so it only runs
     * on the Windows host -- never inside this container. mt5-sync/mt5_live.py is
     * that host agent; it POSTs here and the browser reads the result over SSE, so
     * a phone on the same network sees the same feed without touching MT5 itself.
     **********************************************/
    let liveSnapshot = null            // newest payload from the host agent
    const liveClients = new Set()      // connected SSE responses
    /* When the agent last checked in, and why it has nothing to send. The agent
       posts this every tick it cannot read MT5, so "no agent" and "agent running,
       terminal silent" stop looking identical from here -- they did before, and the
       page blamed the agent for both. */
    let liveAgentSeenAt = 0
    let liveAgentReason = null
    // Three missed heartbeats, so one slow tick does not read as a dead agent.
    const liveAgentIsUp = () => (Date.now() - liveAgentSeenAt) < 5000

    const liveIsStale = () => !liveSnapshot || (Date.now() - liveSnapshot.receivedAt) > 15000

    /* Journal change notifications ride the SAME stream as the live snapshot, as a
       NAMED SSE event -- one connection per browser serves both, and Live.vue's
       unnamed `onmessage` handler never sees these.
       Why push at all: the journal pages used to poll on a 60s timer (and most
       pages never refreshed at all), so a trade could sit invisible for a minute
       after it was already in the database. Pages now re-fetch the moment the
       version moves, which is as soon as the sync finishes writing. */
    let journalVersion = 0
    let journalUpdatedAt = null

    const sendEvent = (client, name, payload) => {
        try {
            client.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)
            if (typeof client.flush === 'function') client.flush()
        } catch { /* dropped on 'close' */ }
    }

    const bumpJournal = (reason) => {
        journalVersion += 1
        journalUpdatedAt = Date.now()
        const payload = { version: journalVersion, updatedAt: journalUpdatedAt, reason: reason || null }
        for (const client of liveClients) sendEvent(client, 'journal', payload)
        console.log(` -> Journal v${journalVersion} (${reason || 'changed'}) -> ${liveClients.size} listener(s)`)
    }

    // Polling fallback for anything that cannot hold an EventSource open.
    app.get('/api/journal/version', requireAuth, (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.send({ version: journalVersion, updatedAt: journalUpdatedAt })
    })

    /**********************************************
     * CONNECTIONS STATUS (Settings page)
     *
     * Reports what this server is wired to -- MT5 live feed, database, R2 -- so
     * the Settings page can answer "is it connected?" without anyone SSHing in to
     * read .env.
     *
     * READ-ONLY, and every secret is reduced to a boolean or a redacted host.
     * The Mongo URI is never returned as-is: it carries the database password,
     * which has no business reaching a browser, and anything sent here would also
     * land in the R2 database backups.
     *
     * Configuration stays in .env on purpose. Writing these from the UI would mean
     * storing those same credentials in MongoDB (readable back by the logged-in
     * user, and copied into every backup), which is strictly worse than a file on
     * the host that never leaves it.
     **********************************************/
    const redactMongoHost = (uri) => {
        if (!uri) return null
        try {
            // Strip any user:pass@ before parsing, then keep only the host.
            const noCreds = uri.replace(/\/\/[^@/]*@/, '//')
            const m = noCreds.match(/^mongodb(\+srv)?:\/\/([^/?]+)/i)
            return m ? m[2] : null
        } catch { return null }
    }

    app.get('/api/connections', requireAuth, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        const mongoHost = redactMongoHost(databaseURI)
        const snap = liveSnapshot
        res.send({
            mt5: {
                // In local mode the proof of life is the host agent's last POST.
                liveFeed: snap
                    ? { connected: !liveIsStale(), ageSeconds: Math.floor((Date.now() - snap.receivedAt) / 1000), positions: snap.positions.length, login: snap.login }
                    : { connected: false, ageSeconds: null, positions: 0, login: null },
            },
            database: {
                host: mongoHost,
                name: tradenoteDatabase,
                // mongodb+srv:// is what Atlas hands out; a bare host:port is local.
                isAtlas: !!(databaseURI && /mongodb\+srv:\/\//i.test(databaseURI)),
            },
            storage: { r2Enabled, publicUrl: r2PublicUrl || null },
            journal: { version: journalVersion, updatedAt: journalUpdatedAt },
        })
    })

    const applyLiveSnapshot = (b) => {
        /* One terminal, switched between logins, means consecutive frames can
           describe DIFFERENT accounts. Every field below is replaced wholesale on
           each frame, so they follow the switch on their own -- except `stops`,
           which is deliberately merged across frames (see below) and would
           otherwise carry the previous account's tickets into this one. */
        const sameAccount = liveSnapshot && (liveSnapshot.login ?? null) === (b.login ?? null)
            && (liveSnapshot.server ?? null) === (b.server ?? null)
        liveSnapshot = {
            login: b.login ?? null,
            server: b.server ?? null,   // with login: the account orders are checked against
            currency: b.currency ?? 'USD',
            balance: Number(b.balance) || 0,
            equity: Number(b.equity) || 0,
            profit: Number(b.profit) || 0,      // floating P&L of open positions
            margin: Number(b.margin) || 0,
            marginFree: Number(b.marginFree) || 0,
            positions: Array.isArray(b.positions) ? b.positions : [],
            // Orders placed but not yet filled. Absent from an agent older than
            // this field, which reads the same as "none pending" -- the shape the
            // page renders either way.
            pending: Array.isArray(b.pending) ? b.pending : [],
            // {ticket: {sl, tp}} for today's trades, closed ones included. Merged
            // across frames rather than replaced: a position that closes drops out
            // of the agent's next snapshot, and forgetting its stops the moment it
            // closes would lose them for good -- MT5 keeps post-entry stops only
            // while the position is open. The merge starts over on an account
            // switch; carrying it would attribute one account's stops to another.
            stops: {
                ...(sameAccount ? (liveSnapshot?.stops || {}) : {}),
                ...(b.stops && typeof b.stops === 'object' ? b.stops : {}),
            },
            ticks: b.ticks && typeof b.ticks === 'object' ? b.ticks : {},
            lock: b.lock ?? null,   // set by the server only (see trackRisk)
            agentTime: Number(b.t) || null,
            receivedAt: Date.now(),
        }
        const frame = `data: ${JSON.stringify(liveSnapshot)}\n\n`
        for (const client of liveClients) {
            try {
                client.write(frame)
                // compression() buffers by default, which would hold SSE frames
                // until the buffer fills -- flush so each tick leaves immediately.
                if (typeof client.flush === 'function') client.flush()
            } catch { /* dropped below on 'close' */ }
        }
    }

    app.post('/api/live', validateApiKey, (req, res) => {
        const body = req.body || {}
        /* A heartbeat says the agent is alive but has nothing to report, so it must
           NOT overwrite the snapshot: the last real frame stays on screen, ageing
           visibly, instead of the page emptying the moment the EA goes quiet. It
           carries no account data, so it needs no account check. */
        if (body.agentHeartbeat) {
            liveAgentSeenAt = Date.now()
            liveAgentReason = typeof body.reason === 'string' ? body.reason.slice(0, 300) : null
            return res.send({ ok: true, heartbeat: true, clients: liveClients.size })
        }
        // A frame IS account data (positions, balance): same rule as the journal.
        // An agent too old to send `server` is refused rather than trusted.
        const label = syncLabel(body.login, body.server)
        if (!allowedSyncAccounts(currentUser.value).includes(label)) return refuseAccount(res, label)
        liveAgentSeenAt = Date.now()
        liveAgentReason = null
        applyLiveSnapshot({ ...body, lock: trackRisk(currentUser.value.objectId, label, Number(body.equity)) })
        // Orders placed in the app ride back on the agent's own once-a-second POST:
        // no second connection, and delivered at most once (see takeOrdersFor).
        res.send({ ok: true, clients: liveClients.size, orders: takeOrdersFor(currentUser.value.objectId, label) })
    })

    /**********************************************
     * ORDERS PLACED FROM TRADENOTE
     *
     * The browser queues a request; the host agent (mt5_live.py, on the machine
     * running MetaTrader 5) picks it up on its next live POST, sends it through
     * the terminal and reports the result. Actions:
     *   open   -- market, or a pending limit/stop. A reason and a setup are
     *             REQUIRED before anything is queued -- the point of the feature;
     *   modify -- SL/TP of an open position, or price/SL/TP of a pending order;
     *   cancel -- a pending order.
     *
     * Safety rails, all server-side:
     *   - browser session only: an api key (what the sync carries) cannot trade;
     *   - the account must be an allowed sync account AND the one the terminal is
     *     logged into right now, and the agent must be live;
     *   - stop loss required (also on a modify), lot <= OVERTRADE_LOT_CAP, entry
     *     and stops on the right side of the live price;
     *   - modify/cancel only reach a ticket the live snapshot shows open on that
     *     account right now;
     *   - delivered once, expires after ORDER_TTL_MS if no agent took it (never
     *     fired late at a stale price), and clientId makes a double-tap one order.
     * Pending orders live in memory (they expire in seconds anyway); every request
     * and its outcome is also kept in the `orderRequests` class.
     **********************************************/
    /* Drawdown lock (src/utils/riskLock.js): equity LOCK_PCT% under its peak blocks
       NEW entries for an hour. modify/cancel stay open so risk can still be cut.
       Peak and lock live in the `riskLocks` class (one row per account) so a
       restart cannot be used to dodge a lock. The peak is learned from live frames,
       i.e. it starts at the equity seen when this first runs. Deposits and
       withdrawals move the peak by the same amount (peak = old peak + gains), so
       only trading results count as drawdown; the net flow comes from /api/account.
       shortcut: direct MT5 clicks are not blocked, only orders sent from TradeNote;
       a withdrawal shows as a drop until the next account sync (about a minute). */
    const riskFlows = new Map()    // account label -> deposits - withdrawals, from /api/account
    const riskStates = new Map()   // account label -> { objId, peak, armed, lockedUntil, savedAt }
    const riskLoading = new Set()
    const riskClass = ParseNode.Object.extend('riskLocks')
    const loadRisk = async (userId, label) => {
        const q = new ParseNode.Query('riskLocks')
        q.equalTo('user', { __type: 'Pointer', className: '_User', objectId: userId })
        q.equalTo('account', label)
        let o = await q.first({ useMasterKey: true })
        if (!o) {
            o = new riskClass()
            const ACL = new ParseNode.ACL()
            ACL.setReadAccess(userId, true)
            o.setACL(ACL)
            o.set('user', { __type: 'Pointer', className: '_User', objectId: userId })
            o.set('account', label)
            await o.save(null, { useMasterKey: true })
        }
        return { objId: o.id, peak: o.get('peak') || 0, armed: o.get('armed') !== false, lockedUntil: o.get('lockedUntil') || 0, flow: o.get('flow') ?? null, savedAt: Date.now() }
    }
    /* Loss-streak cooldown (streakLockUntil): read from the stored closed trades, so it
       is only as fresh as the journal sync (about a minute). Orders check it fresh;
       the live frame only needs a cached copy to show the countdown. */
    const streakCache = new Map()   // label -> { until, at, loading }
    const streakFor = async (userId, label) => {
        const days = await fetchDayDocs({ fromUnix: Math.floor(Date.now() / 1000) - 2 * 86400, userId, account: label })
        return streakLockUntil(flattenTrades(days))
    }
    function cachedStreak(userId, label) {
        const c = streakCache.get(label) || { until: 0, at: 0, loading: false }
        streakCache.set(label, c)
        if (!c.loading && Date.now() - c.at > 30000) {
            c.loading = true
            streakFor(userId, label).then((u) => { c.until = u; c.at = Date.now() })
                .catch((e) => console.error(' -> streak lock error', e.message))
                .finally(() => { c.loading = false })
        }
        return c.until > Date.now() ? c.until : 0
    }
    function trackRisk(userId, label, equity) {
        const st = riskStates.get(label)
        if (!st) {
            if (!riskLoading.has(label)) {
                riskLoading.add(label)
                loadRisk(userId, label).then((s) => riskStates.set(label, s))
                    .catch((e) => console.error(' -> risk lock load error', e.message))
                    .finally(() => riskLoading.delete(label))
            }
            return null
        }
        // Money moved since last frame shifts the peak with it.
        const flow = riskFlows.get(label)
        const base = flow == null ? st : { ...st, peak: st.flow == null ? st.peak : st.peak + (flow - st.flow) }
        const next = nextLockState(base, equity, Date.now())
        next.flow = flow ?? st.flow
        // Persist a new lock at once; a rising peak at most once a minute.
        const lockChanged = next.lockedUntil !== st.lockedUntil
        const savedAt = (lockChanged || next.flow !== st.flow || Date.now() - st.savedAt > 60000) && (lockChanged || next.flow !== st.flow || next.peak !== st.peak) ? Date.now() : st.savedAt
        riskStates.set(label, { objId: st.objId, peak: next.peak, armed: next.armed, lockedUntil: next.lockedUntil, flow: next.flow, savedAt })
        if (savedAt !== st.savedAt) {
            riskClass.createWithoutData(st.objId).save({ peak: next.peak, armed: next.armed, lockedUntil: next.lockedUntil, flow: next.flow ?? null }, { useMasterKey: true })
                .catch((e) => console.error(' -> risk lock save error', e.message))
        }
        return { until: next.lockedUntil > Date.now() ? next.lockedUntil : 0, ddPct: next.ddPct, peak: next.peak, limitPct: LOCK_PCT, streakUntil: cachedStreak(userId, label) }
    }

    const ORDER_TTL_MS = 15000
    const pendingOrders = new Map()   // id -> { userId, account, payload, createdAt, status }
    const userPtr = (id) => ({ __type: 'Pointer', className: '_User', objectId: id })

    const saveOrderRecord = async (fields, existing) => {
        const obj = existing || new (ParseNode.Object.extend('orderRequests'))()
        for (const [k, v] of Object.entries(fields)) obj.set(k, v)
        if (!existing) {
            const ACL = new ParseNode.ACL()
            ACL.setReadAccess(fields.user.objectId, true)
            obj.setACL(ACL)
        }
        return obj.save(null, { useMasterKey: true })
    }
    const setOrderStatus = async (id, fields) => {
        const q = new ParseNode.Query('orderRequests')
        const obj = await q.get(id, { useMasterKey: true }).catch(() => null)
        if (obj) await saveOrderRecord(fields, obj)
    }

    function takeOrdersFor(userId, account) {
        const out = []
        for (const [id, o] of pendingOrders) {
            if (o.userId !== userId || o.status !== 'queued') continue
            if (Date.now() - o.createdAt > ORDER_TTL_MS) {
                o.status = 'expired'
                setOrderStatus(id, { status: 'expired', message: 'No agent picked it up in time; not sent.' }).catch(() => {})
                continue
            }
            if (o.account !== account) continue
            o.status = 'dispatched'
            setOrderStatus(id, { status: 'dispatched' }).catch(() => {})
            out.push({ id, ...o.payload })
        }
        return out
    }
    // Forget finished orders after a while; their record stays in the database.
    setInterval(() => {
        for (const [id, o] of pendingOrders) if (Date.now() - o.createdAt > 10 * 60000) pendingOrders.delete(id)
    }, 60000).unref()


    app.post('/api/orders', requireAuth, async (req, res) => {
        // Session only: requireAuth also accepts the sync's api key, which must
        // never be enough to place a trade.
        const userId = req.tradenoteUserId
        if (!userId) return res.status(403).send({ error: 'Log in to place orders.' })
        const user = currentUser.value
        const b = req.body || {}
        try {
            const clientId = String(b.clientId || '').slice(0, 64)
            for (const [id, o] of pendingOrders) {
                if (o.userId === userId && clientId && o.clientId === clientId) return res.send({ id, status: o.status })
            }
            const snap = liveSnapshot
            if (!liveAgentIsUp() || !snap || syncLabel(snap.login, snap.server) !== b.account) {
                return res.status(409).send({ error: 'MetaTrader 5 is not live on this account right now, so the order was not queued.' })
            }
            if (!allowedSyncAccounts(user).includes(b.account)) return res.status(403).send({ error: 'This account is not allowed to sync/trade (Settings).' })
            const action = b.action || 'open'
            if (action === 'open') {
                // Fail closed: no lock state yet (first seconds after a restart) = no new entries.
                const st = riskStates.get(b.account)
                if (!st) return res.status(409).send({ error: 'Risk lock is still loading; try again in a few seconds.' })
                if (st.lockedUntil > Date.now()) {
                    return res.status(423).send({ error: `Trading is locked after a ${LOCK_PCT}% drawdown until ${new Date(st.lockedUntil).toISOString().slice(11, 16)} UTC.`, until: st.lockedUntil })
                }
                // Fail closed too: if the history cannot be read we cannot know the streak.
                let streakUntil
                try { streakUntil = await streakFor(userId, b.account) } catch (e) {
                    console.error(' -> streak lock check error', e.message)
                    return res.status(503).send({ error: 'Could not check the loss-streak cooldown; try again.' })
                }
                if (streakUntil > Date.now()) {
                    return res.status(423).send({ error: `Cooldown after 2 losing trades in a row until ${new Date(streakUntil).toISOString().slice(11, 16)} UTC.`, until: streakUntil })
                }
            }
            const tpOf = (v) => (v === '' || v == null ? 0 : Number(v))
            let payload, extra = {}
            if (action === 'open') {
                const sq = new ParseNode.Query('setups')
                sq.equalTo('user', userPtr(userId))
                sq.limit(500)
                const setupNames = (await sq.find({ useMasterKey: true })).map((s) => s.get('name'))
                const err = orderError(b, {
                    allowedAccounts: allowedSyncAccounts(user), setupNames,
                    // Settings -> Place Order; unset means required.
                    requireSetupReason: user.orderRequireSetupReason !== false,
                    lotCap: Number(process.env.OVERTRADE_LOT_CAP) || 0.1,
                    tick: snap.ticks && snap.ticks[b.symbol],
                })
                if (err) return res.status(400).send({ error: err })
                const type = b.type || 'market'
                payload = {
                    action, account: b.account, symbol: b.symbol, side: b.side, type, lot: Number(b.lot),
                    price: type === 'market' ? 0 : Number(b.price), sl: tpOf(b.sl), tp: tpOf(b.tp),
                }
                extra = { setup: String(b.setup || ''), reason: String(b.reason || '').trim(), linked: false }
            } else if (action === 'closeAll') {
                // Every position the terminal reports right now on this account.
                const tickets = (snap.positions || []).map((p) => Number(p.ticket))
                if (!tickets.length) return res.status(400).send({ error: 'There are no open positions to close.' })
                payload = { action, account: b.account, tickets }
            } else {
                const ticket = Number(b.ticket)
                const pending = (snap.pending || []).find((p) => Number(p.ticket) === ticket)
                const target = pending || (snap.positions || []).find((p) => Number(p.ticket) === ticket)
                const err = changeError({ ...b, action }, { target, tick: target && snap.ticks && snap.ticks[target.symbol] })
                if (err) return res.status(400).send({ error: err })
                payload = { action, account: b.account, ticket, symbol: target.symbol, side: target.side, target: pending ? 'pending' : 'position' }
                if (action === 'modify') Object.assign(payload, { price: pending ? Number(b.price) : 0, sl: Number(b.sl), tp: tpOf(b.tp) })
            }
            const rec = await saveOrderRecord({ user: userPtr(userId), ...payload, ...extra, status: 'queued', clientId })
            pendingOrders.set(rec.id, { userId, account: b.account, clientId, payload, createdAt: Date.now(), status: 'queued' })
            res.send({ id: rec.id, status: 'queued' })
        } catch (error) {
            console.error(' -> order queue error', error.message)
            res.status(500).send({ error: 'Could not queue the order.' })
        }
    })

    app.get('/api/orders/:id', requireAuth, async (req, res) => {
        if (!req.tradenoteUserId) return res.status(403).send({ error: 'Log in.' })
        const q = new ParseNode.Query('orderRequests')
        q.equalTo('user', userPtr(req.tradenoteUserId))
        const obj = await q.get(req.params.id, { useMasterKey: true }).catch(() => null)
        if (!obj) return res.status(404).send({ error: 'Order not found.' })
        // An order that sat queued past its TTL while no agent came by.
        const mem = pendingOrders.get(obj.id)
        if (mem && mem.status === 'queued' && Date.now() - mem.createdAt > ORDER_TTL_MS) takeOrdersFor(mem.userId, '')
        res.setHeader('Cache-Control', 'no-store')
        res.send({
            id: obj.id, status: (mem && mem.status === 'expired') ? 'expired' : obj.get('status'),
            message: obj.get('message') || null, price: obj.get('price') ?? null, positionId: obj.get('positionId') ?? null,
        })
    })

    // The agent's report: filled or rejected, with MT5's own retcode/comment.
    app.post('/api/orders/:id/result', validateApiKey, async (req, res) => {
        const mem = pendingOrders.get(req.params.id)
        if (!mem || mem.userId !== currentUser.value.objectId) return res.status(404).send({ error: 'unknown order' })
        const b = req.body || {}
        const p = mem.payload
        mem.status = !b.ok ? 'rejected'
            : p.action === 'modify' ? 'modified' : p.action === 'cancel' ? 'cancelled'
            : p.action === 'close' || p.action === 'closeAll' ? 'closed'
            : p.type && p.type !== 'market' ? 'placed' : 'filled'
        // A cancelled pending order that came from TradeNote will never become a
        // trade: close its record so the importer stops trying to link it.
        if (b.ok && p.action === 'cancel') {
            const cq = new ParseNode.Query('orderRequests')
            cq.equalTo('user', userPtr(mem.userId))
            cq.equalTo('positionId', String(p.ticket))
            for (const o of await cq.find({ useMasterKey: true })) await saveOrderRecord({ status: 'cancelled', linked: true }, o)
        }
        await setOrderStatus(req.params.id, {
            status: mem.status, message: String(b.message || '').slice(0, 300),
            retcode: Number(b.retcode) || 0, price: Number(b.price) || null,
            positionId: b.positionId ? String(b.positionId) : null,
        })
        res.send({ ok: true })
    })

    /* After an import, attach each filled order's reason + setup to the trade it
       became: a note (reason) and a Techniques tag (setup), the same records the
       History page and AI Analysis already read. Matched by MT5 position id. */
    const linkFilledOrders = async (userId) => {
        const q = new ParseNode.Query('orderRequests')
        q.equalTo('user', userPtr(userId))
        // 'placed' = a pending order: it links once it triggers and is imported
        // (MT5 gives the position the pending order's ticket as its id).
        q.containedIn('status', ['filled', 'placed'])
        q.notEqualTo('linked', true)
        q.greaterThan('createdAt', new Date(Date.now() - 30 * 86400000))
        q.limit(50)
        for (const o of await q.find({ useMasterKey: true })) {
            const pid = String(o.get('positionId') || '')
            if (!pid) continue
            const dq = new ParseNode.Query('trades')
            dq.equalTo('user', userPtr(userId))
            dq.equalTo('account', o.get('account'))
            dq.greaterThanOrEqualTo('dateUnix', Math.floor(o.createdAt.getTime() / 1000) - 2 * 86400)
            dq.select('trades', 'dateUnix')
            let hit = null
            for (const d of await dq.find({ useMasterKey: true })) {
                const t = (d.get('trades') || []).find((x) => String(x.positionId) === pid)
                if (t) { hit = { tradeId: t.id, dateUnix: d.get('dateUnix') }; break }
            }
            if (!hit) continue   // not imported yet; the next import retries
            // Placed without a setup or reason (allowed in Settings): nothing to attach.
            if (!o.get('setup') && !o.get('reason')) { await saveOrderRecord({ linked: true, tradeId: hit.tradeId }, o); continue }
            const nq = new ParseNode.Query('notes')
            nq.equalTo('user', userPtr(userId))
            nq.equalTo('tradeId', hit.tradeId)
            const note = (await nq.first({ useMasterKey: true })) || new (ParseNode.Object.extend('notes'))()
            if (!note.id) {
                const ACL = new ParseNode.ACL()
                ACL.setReadAccess(userId, true); ACL.setWriteAccess(userId, true)
                note.setACL(ACL)
                note.set('user', userPtr(userId))
                note.set('tradeId', hit.tradeId)
                note.set('dateUnix', hit.dateUnix)
                note.set('account', o.get('account'))
                if (o.get('setup')) note.set('note', `Setup: ${o.get('setup')}`)
            }
            if (o.get('reason')) note.set('reason', o.get('reason'))
            await note.save(null, { useMasterKey: true })
            if (o.get('setup')) {
                const tagId = await useEnsureTechniqueTag(ParseNode, o.get('setup'))
                await useAssignTag(ParseNode, { tradeId: hit.tradeId, dateUnix: hit.dateUnix, account: o.get('account'), tagId })
            }
            await saveOrderRecord({ linked: true, tradeId: hit.tradeId }, o)
        }
    }

    // Plain snapshot, for a first paint before the stream delivers its first frame
    // (and as a fallback anywhere EventSource is unavailable).
    app.get('/api/live', requireAuth, (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.send({
            stale: liveIsStale(),
            snapshot: liveSnapshot,
            agent: { up: liveAgentIsUp(), reason: liveAgentReason },
        })
    })

    app.get('/api/live/stream', requireAuth, (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders()

        liveClients.add(res)
        if (liveSnapshot) res.write(`data: ${JSON.stringify(liveSnapshot)}\n\n`)
        // Baseline so a page that connects late can tell whether it missed a bump
        // while it was away (tab backgrounded, laptop asleep, brief disconnect).
        sendEvent(res, 'journal', { version: journalVersion, updatedAt: journalUpdatedAt, reason: 'hello' })

        // Comment frames keep proxies and idle-socket timeouts from closing a quiet
        // stream (a closed market pushes nothing for hours).
        const beat = setInterval(() => {
            try { res.write(': ping\n\n'); if (typeof res.flush === 'function') res.flush() } catch { /* closing */ }
        }, 20000)

        req.on('close', () => {
            clearInterval(beat)
            liveClients.delete(res)
        })
    })

    app.post('/api/account', validateApiKey, async (req, res) => {
        try {
            const b = req.body || {}
            const label = syncLabel(b.login, b.server)
            if (!allowedSyncAccounts(currentUser.value).includes(label)) return refuseAccount(res, label)
            const query = new ParseNode.Query(ParseNode.User)
            query.equalTo('objectId', currentUser.value.objectId)
            const user = await query.first({ useMasterKey: true })
            if (!user) return res.status(404).send({ error: 'user not found' })

            riskFlows.set(label, (Number(b.deposit) || 0) - (Number(b.withdrawal) || 0))
            let arr = user.get('mt5Accounts')
            if (!Array.isArray(arr)) arr = []
            const rec = {
                login: b.login,
                server: b.server,
                currency: b.currency,
                balance: Number(b.balance) || 0,
                deposit: Number(b.deposit) || 0,
                withdrawal: Number(b.withdrawal) || 0,
                // Dated deposits/withdrawals so the equity curve can drop on the
                // day money left the account (each: {t: unix, amount, type}).
                cashFlows: Array.isArray(b.cashFlows) ? b.cashFlows : [],
                updatedAt: Date.now(),
            }
            const idx = arr.findIndex(a => String(a.login) === String(b.login))
            if (idx >= 0) arr[idx] = rec; else arr.push(rec)
            user.set('mt5Accounts', arr)
            await user.save(null, { useMasterKey: true })
            res.status(200).send({ ok: true })
        } catch (error) {
            console.error('account update error', error.message);
            res.status(500).send({ error: error.message });
        }
    });

    app.post('/api/databento', async (req, res) => {
        //console.log(" calling databento")
        const data = req.body;
        //console.log(" data "+JSON.stringify(data))
        try {
            const username = data.username;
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

            let responseBack
            axios.request(config)
                .then((response) => {
                    //console.log("\n -> Resp " + response.data)
                    responseBack = response.data
                    res.status(200).send(responseBack);
                })
                .catch((error) => {
                    console.log(error);
                    res.status(500).send({ error: error });
                });

        } catch (error) {
            console.error(error);
            res.status(500).send({ error: error });
        }
    })

    console.log(`\nMT5 SOURCE: local (host agents push to /api/live)`)
};

/**************************** END APIs ****************************/

const startIndex = async () => {

    const startServer = async () => {
        console.log("\nSTARTING NODEJS SERVER")
        return new Promise(async (resolve, reject) => {
            server = app.listen(port, function () {
                console.log(' -> TradeNote server started on http://localhost:' + port)
            });
            resolve(server)
        })
    }

    const runServer = async () => {
        console.log("\nRUNNING SERVER");
    
        return new Promise(async (resolve, reject) => {
            if (process.env.NODE_ENV == 'dev') {
                // Set up proxy for development environment
                const proxy = new Proxy.createProxyServer({
                    target: { host: 'localhost', port: PROXY_PORT },
                });

                // http-proxy emits 'error' on a failed connection (e.g. the brief window
                // before Vite's own listener is up, or if Vite restarts). An EventEmitter
                // with no 'error' listener throws on that event by default, which crashes
                // this whole process -- Express, Parse Server, the Mongo connection, all of
                // it -- for what should just be "tell the browser to retry". Handle it.
                proxy.on('error', (err, req, res) => {
                    console.error(' -> Vite dev proxy error: ' + err.message)
                    if (res && !res.headersSent && typeof res.writeHead === 'function') {
                        res.writeHead(502, { 'Content-Type': 'text/plain' })
                        res.end('Dev server is starting, please retry in a moment.')
                    }
                });

                // Middleware to handle API routes first (do not pass to Vite)
                app.use('/api/*', (req, res, next) => {
                    // Handle API routes here
                    //console.log("Handling API route:", req.url);
                    next(); // Continue processing the request for /api/* routes
                });
    
                // Set up API routes for dev mode as well
                setupApiRoutes(app);
    
                // Proxy all other routes (non-API) to Vite
                app.use((req, res, next) => {
                    if (req.url.startsWith('/api/')) {
                        return next(); // Let the /api/* routes be handled by the previous middleware
                    }
                    proxy.web(req, res); // Proxy all other routes to Vite
                });
    
                // Start Vite dev server.
                // usePolling is required for HMR to work through a Docker bind mount on
                // Windows/WSL2, where native file-change events don't propagate.
                const vite = await Vite.createServer({
                    server: {
                        port: PROXY_PORT,
                        watch: { usePolling: true, interval: 300 }
                    }
                });
                vite.listen();
                // Proxy websocket upgrades (Vite HMR) so the browser hot-reloads on edits
                if (server) {
                    server.on('upgrade', (req, socket, head) => {
                        if (!req.url.startsWith('/api/') && !req.url.startsWith('/parse')) {
                            proxy.ws(req, socket, head);
                        }
                    });
                }
                console.log(" -> Running vite dev server");
                resolve();
            } else {
                // In production, handle API routes normally
                app.use('/api/*', express.json(), (req, res, next) => {
                    //console.log(`Received API request: ${req.method} ${req.url}`);
                    next(); // Pass control to specific API handlers
                });
    
                // Set up API routes for production
                setupApiRoutes(app);
    
                // Everything under /assets is content-hashed by Vite (e.g.
                // vendor-echarts-Ch0r4Mt-.js), so a given URL's bytes can never
                // change -- a new build emits a new filename. Serve it immutable
                // for a year. Without this express.static defaults to max-age=0,
                // which makes the browser revalidate the whole ~800KB payload on
                // every navigation; since this app full-reloads the document on
                // each nav, that was a round-trip per asset, every single time.
                app.use('/assets', express.static(path.resolve('dist', 'assets'), {
                    immutable: true,
                    maxAge: '1y',
                }));

                // Everything else in dist (favicon, etc.) with default caching.
                app.use(express.static('dist'));

                // Fallback for SPA. index.html must NOT be cached: it is the only
                // file whose name is stable, and it is what points at the newest
                // hashed asset names -- caching it would pin the browser to an old
                // build's assets after a rebuild.
                app.get('*', (req, res) => {
                    res.setHeader('Cache-Control', 'no-cache');
                    res.sendFile(path.resolve('dist', 'index.html'));
                });
                console.log(" -> Running prod server");
                resolve();
            }
        });
    };
    

    const setupParseServer = async () => {
        console.log("\nSTARTING PARSE SERVER")
        return new Promise(async (resolve, reject) => {
            const serv = new ParseServer({
                databaseURI: databaseURI,
                appId: process.env.APP_ID,
                masterKey: process.env.MASTER_KEY,
                port: port,
                masterKeyIps: ['0.0.0.0/0', '::/0'],
                allowClientClassCreation: false,
                allowExpiredAuthDataToken: false
            });

            // EXPRESS USE
            await serv.start().then(() => {
                app.use('/parse', serv.app);
                console.log(" -> ParseNode server started")
                resolve()
            })
        })
    }

    await startServer()
    await setupParseServer()
    await runServer()

    /*var parseDashboard = new ParseDashboard({
        "apps": [{
            "serverURL": "/parse",
            "appId": process.env.APP_ID,
            "masterKey": process.env.MASTER_KEY,
            "appName": "TradeNote"
        }],
        "trustProxy": true
    });*/



    if (process.env.PARSE_DASHBOARD) app.use('/parseDashboard', parseDashboard)

    //INIT
    //console.log("\nInitializing ParseNode")
    ParseNode.initialize(process.env.APP_ID)
    ParseNode.serverURL = "http://localhost:" + port + "/parse"
    ParseNode.masterKey = process.env.MASTER_KEY

    await seedLoginUser()
}

/**
 * Single-user convenience: keep one login in sync with TRADENOTE_USER /
 * TRADENOTE_PASSWORD from the environment. Creates the account on first boot;
 * on later boots, only resets the password if it actually changed in .env.
 * Skipped entirely when either variable is unset.
 *
 * Parse Server's revokeSessionOnPasswordReset defaults to true — resetting the
 * password revokes every existing session for that user. Doing that on every
 * boot (even when the password hadn't changed) logged out any already-open
 * browser tab out from under itself on each restart, which showed up as every
 * page hanging on "Invalid session token". Logging in first to check whether
 * the current password still works avoids the needless reset.
 *
 * Never throws: a seeding problem must not stop the server from starting.
 */
async function seedLoginUser() {
    const username = (process.env.TRADENOTE_USER || '').trim()
    const password = process.env.TRADENOTE_PASSWORD || ''
    if (!username || !password) return

    console.log("\nSEEDING LOGIN USER")
    try {
        const query = new ParseNode.Query(ParseNode.User)
        query.equalTo("username", username)
        const existing = await query.first({ useMasterKey: true })

        if (!existing) {
            const user = new ParseNode.User()
            user.set("username", username)
            user.set("email", username.includes('@') ? username : `${username}@tradenote.local`)
            user.set("password", password)
            await user.signUp(null, { useMasterKey: true })
            console.log(` -> Created user ${username}`)
            return
        }

        try {
            await ParseNode.User.logIn(username, password)
            console.log(` -> Password for ${username} unchanged, leaving existing sessions intact`)
        } catch (loginError) {
            existing.set("password", password)
            await existing.save(null, { useMasterKey: true })
            console.log(` -> Password for ${username} changed in .env, reset (existing sessions revoked)`)
        }
    } catch (e) {
        console.log(` -> Could not seed login user: ${e.message}`)
    }
}

startIndex()
