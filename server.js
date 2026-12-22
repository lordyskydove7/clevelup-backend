// ===== CLEVELUP BACKEND - FINAL FIXED + FCM + WEBHOOK - Render =====
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const axios = require("axios");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const crypto = require("crypto");

const app = express();

// ===== ENV - MUST BE FIRST =====
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";
const PAYSTACK_PUBLIC = process.env.PAYSTACK_PUBLIC_KEY || "";
const VTPASS_API_KEY = process.env.VTPASS_API_KEY || "";
const VTPASS_SECRET_KEY = process.env.VTPASS_SECRET_KEY || "";
const VTPASS_BASE = process.env.VTPASS_BASE || "https://api.vtpass.com/api";
const OPAY_ACCOUNT_NAME = process.env.OPAY_ACCOUNT_NAME || "ClevelUp";
const OPAY_ACCOUNT_NUMBER = process.env.OPAY_ACCOUNT_NUMBER || "";

// ===== Firebase Admin =====
let serviceAccount = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try { serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch(e){ console.error("❌ FIREBASE_SERVICE_ACCOUNT parse error", e.message); }
}
if (serviceAccount) {
  try{
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DATABASE_URL || "https://clevelup-d1778-default-rtdb.firebaseio.com"
    });
    console.log("✅ Firebase Admin initialized");
  }catch(e){ console.error("❌ Firebase init error", e.message); serviceAccount = null; }
} else {
  console.log("⚠️ No service account - running without Firebase");
}
const db = serviceAccount ? admin.database() : null;
function needDb(req,res,next){
  if(!db) return res.status(500).json({success:false,message:"Firebase not configured on server - Set FIREBASE_SERVICE_ACCOUNT in Render"});
  next();
}

// ===== PAYSTACK WEBHOOK - MUST BE BEFORE express.json() =====
// Webhook need raw body to verify signature. If express.json() run first, signature go always fail.
app.post("/api/paystack/webhook", express.raw({type: 'application/json'}), async (req,res) => {
  try{
    if(!PAYSTACK_SECRET || !db) return res.sendStatus(200);
    const hash = crypto.createHmac('sha512', PAYSTACK_SECRET).update(req.body).digest('hex');
    if(hash !== req.headers['x-paystack-signature']) return res.sendStatus(401);
    const event = JSON.parse(req.body.toString());
    if(event.event === 'charge.success'){
      const data = event.data;
      const reference = data.reference;
      const amount = data.amount / 100;
      // uid from metadata - frontend dey send am
      let uid = data.metadata?.uid || null;
      if(!uid && data.metadata?.custom_fields){
        const f = data.metadata.custom_fields.find(x=>x.variable_name==='uid');
        if(f) uid = f.value;
      }
      if(!uid) return res.sendStatus(200);
      // Idempotency - no double credit
      const claimSnap = await db.ref(`paystackClaims/${reference}`).once("value");
      if(claimSnap.exists()) return res.sendStatus(200);
      await db.ref(`paystackClaims/${reference}`).set({ uid, amount, at: Date.now(), via: 'webhook' });
      await changeWallet(uid, amount);
      await addHistory(uid,{title:"Wallet Top-up (Paystack)", amount, type:"topup", desc:`Paystack ${reference} via webhook`});
      await notifyUser(uid,"💰 Wallet Top-up",`₦${amount.toLocaleString()} added to your wallet`);
    }
    res.sendStatus(200);
  }catch(e){ console.error('Webhook error', e.message); res.sendStatus(200); }
});

// ===== STANDARD SETUP =====
app.use(helmet());
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));

const ALLOWED_ORIGINS = [
  "https://lordyskydove7.github.io",
  "https://lordyskydove7.github.io/clevelup-app",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://localhost:8080"
];
app.use(cors({
  origin: function(origin, cb){
    if(!origin) return cb(null, true);
    if(ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  credentials: true
}));
app.use(morgan("combined"));

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: {success:false, message:"Too many requests, wait small"}
});
app.use(generalLimiter);

const moneyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: {success:false, message:"Too many money requests, wait 1 min"}
});
app.use("/api/wallet/send", moneyLimiter);
app.use("/api/escrow/create", moneyLimiter);
app.use("/api/paystack/verify", moneyLimiter);
app.use("/api/verify-paystack", moneyLimiter);
app.use("/api/verify-payment", moneyLimiter);
app.use("/api/send-push", moneyLimiter);

// ===== Helpers - TRANSACTION SAFE =====
function validate(body, fields){
  for(let f of fields){
    if(body[f] === undefined || body[f] === null || body[f] === ""){
      return f;
    }
  }
  return null;
}
async function getWallet(uid){
  const snap = await db.ref(`users/${uid}/wallet`).once("value");
  let bal = snap.val();
  if(bal === null || bal === undefined || typeof bal === 'object'){
    bal = 0;
    await db.ref(`users/${uid}/wallet`).set(0);
  }
  return { balance: Number(bal) || 0 };
}
// FIXED: Atomic - no double-spend, no rollback wahala
// delta: +100 to credit, -100 to debit. Returns true if success, false if insufficient
async function changeWallet(uid, delta){
  const ref = db.ref(`users/${uid}/wallet`);
  let ok = true;
  await ref.transaction(current => {
    const bal = Number(current) || 0;
    const next = bal + delta;
    if(next < 0){ ok = false; return; } // abort transaction
    return next;
  });
  return ok;
}
async function addHistory(uid, entry){
  await db.ref(`transactions/${uid}`).push({...entry, createdAt: Date.now(), status:"Success"});
}

// ===== FCM - REAL PUSH =====
async function sendFCM(toUid, title, body, extra={}){
  try{
    if(!serviceAccount || !db) return;
    const snap = await db.ref(`users/${toUid}/fcmToken`).once("value");
    const token = snap.val();
    if(!token) return;
    const cleanData = {};
    for(let k in extra){ cleanData[k] = String(extra[k]); }
    await admin.messaging().send({
      token,
      notification: { title, body },
      data: { title, body, ...cleanData },
      android: { notification: { sound: 'default', channelId: 'clevelup' } },
      apns: { payload: { aps: { sound: 'default' } } }
    });
  }catch(e){
    if(e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token'){
      await db.ref(`users/${toUid}/fcmToken`).remove().catch(()=>{});
    }
    console.log("FCM fail:", e.message);
  }
}
async function notifyUser(toUid, title, body, extra={}){
  if(!db) return;
  await db.ref(`notifications/${toUid}`).push({title, body, ...extra, read:false, at: Date.now()});
  await sendFCM(toUid, title, body, extra);
}
async function findUserByEmailOrPhoneOrUid(to){
  if(!to) return null;
  const byUid = await db.ref(`users/${to}`).once("value");
  if(byUid.exists()) return { uid: to, ...byUid.val() };
  const usersSnap = await db.ref("users").once("value");
  const users = usersSnap.val() || {};
  for(let uid in users){
    const u = users[uid];
    if(u.email === to || u.phone === to || u.uid === to) return { uid, ...u };
  }
  return null;
}

// ===== Auth Middleware =====
async function authMiddleware(req,res,next){
  if(!db) return res.status(500).json({success:false,message:"Firebase not configured"});
  const header = req.headers.authorization || "";
  const token = header.replace("Bearer ","");
  if(!token) return res.status(401).json({success:false,message:"No token"});
  try{
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    req.email = decoded.email || "";
    const banSnap = await db.ref(`banned/${req.uid}`).once("value");
    if(banSnap.exists()){
      return res.status(403).json({success:false,message:"Your account is banned: "+(banSnap.val().reason||"")});
    }
    next();
  }catch(e){ return res.status(401).json({success:false,message:"Invalid token"}); }
}
async function adminMiddleware(req,res,next){
  try{
    const snap = await db.ref(`users/${req.uid}/isAdmin`).once("value");
    if(snap.val() === true) return next();
    const user = await admin.auth().getUser(req.uid).catch(()=>null);
    const isAdminClaim = user && user.customClaims && user.customClaims.admin === true;
    if(isAdminClaim) return next();
    return res.status(403).json({success:false,message:"Not admin"});
  }catch(e){ return res.status(403).json({success:false,message:"Not admin"}); }
}

// ===== Root + Health =====
app.get("/", (req,res)=> res.json({success:true, message:"ClevelUp Backend is live ✅", firebase: !!db}));
app.get("/health", (req,res)=> res.json({success:true, status:"ok", firebase: !!db, uptime: process.uptime(), time: new Date().toISOString()}));
app.get("/api/health", (req,res)=> res.json({success:true, status:"ok", firebase: !!db, hasPaystack: !!PAYSTACK_PUBLIC, hasPaystackSecret: !!PAYSTACK_SECRET, hasVtpass: !!VTPASS_API_KEY, hasFcm: !!serviceAccount}));

// ===== CONFIG - PUBLIC KEYS ONLY =====
app.get("/api/config", (req,res)=>{
  res.json({
    paystackPublicKey: PAYSTACK_PUBLIC,
    fcmApiKey: process.env.FCM_API_KEY || '',
    fcmProjectId: process.env.FCM_PROJECT_ID || '',
    fcmSenderId: process.env.FCM_SENDER_ID || '',
    fcmAppId: process.env.FCM_APP_ID || '',
    vapidKey: process.env.FCM_VAPID_KEY || '',
    firebaseConfig: {
      apiKey: process.env.FCM_API_KEY || '',
      projectId: process.env.FCM_PROJECT_ID || '',
      messagingSenderId: process.env.FCM_SENDER_ID || '',
      appId: process.env.FCM_APP_ID || ''
    }
  });
});

// ===== FCM ENDPOINTS =====
app.post("/api/fcm/save-token", authMiddleware, async (req,res)=>{
  try{
    const { token } = req.body;
    if(!token) return res.json({success:false,message:"No token"});
    await db.ref(`users/${req.uid}/fcmToken`).set(token);
    res.json({success:true,message:"Token saved"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/send-push", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { toUid, title, body, data } = req.body;
    if(!toUid || !title || !body) return res.json({success:false,message:"toUid + title + body needed"});
    await sendFCM(toUid, title, body, data || {});
    await db.ref(`notifications/${toUid}`).push({title, body, read:false, at: Date.now(), type:"push"});
    res.json({success:true,message:"Push sent"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/fcm/broadcast", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { title, body } = req.body;
    if(!title || !body) return res.json({success:false,message:"title + body needed"});
    const usersSnap = await db.ref("users").once("value");
    const users = usersSnap.val()||{};
    let sent = 0;
    for(let uid in users){
      await notifyUser(uid, title, body, { type:"broadcast" });
      sent++;
    }
    res.json({success:true,message:`Push broadcast sent to ${sent} users`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== PAYSTACK VERIFY BANK =====
app.post("/api/verify-bank", async (req,res)=>{
  try{
    const { account, bank } = req.body;
    if(!account || String(account).length !== 10) return res.json({success:false, message:"Enter 10-digit account"});
    if(!PAYSTACK_SECRET) return res.json({success:false, message:"Paystack secret not set"});
    const bankCodes = {
      'OPay':'999992','PalmPay':'999991','Moniepoint MFB':'50515',
      'Kuda Bank':'50211','Access Bank':'044','GTBank':'058',
      'First Bank':'011','UBA':'033','Zenith Bank':'057',
      'Fidelity Bank':'070','FCMB':'214','Stanbic IBTC':'221',
      'Sterling Bank':'232','Union Bank':'032','Wema Bank':'035',
      'Polaris Bank':'076','Ecobank':'050','Keystone Bank':'082',
    };
    const code = /^\d+$/.test(String(bank).trim()) ? String(bank).trim() : (bankCodes[bank] || '');
    if(!code) return res.json({success:false, message:"Unknown bank"});
    const r = await axios.get(`https://api.paystack.co/bank/resolve?account_number=${account}&bank_code=${code}`, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
    });
    if(r.data.status){
      return res.json({ account_name: r.data.data.account_name, account_number: r.data.data.account_number });
    }
    return res.json({success:false, message: r.data.message});
  }catch(e){ res.status(500).json({success:false, message: e.response?.data?.message || e.message}); }
});

// ===== WALLET =====
app.get("/api/wallet/me", authMiddleware, async (req,res)=>{
  try{
    const w = await getWallet(req.uid);
    const histSnap = await db.ref(`transactions/${req.uid}`).once("value");
    let history = histSnap.val() || {};
    history = Object.keys(history).map(k=>({id:k, ...history[k]})).reverse().slice(0,50);
    res.json({success:true, balance: w.balance||0, history});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/wallet/send", authMiddleware, async (req,res)=>{
  try{
    // FIXED: accept both {to} and {toEmail}, frontend fit send either
    const to = req.body.to || req.body.toEmail;
    const amount = req.body.amount;
    if(!to || !amount) return res.json({success:false,message:"Missing: to / amount"});
    const amt = parseInt(amount);
    if(!amt || amt<10) return res.json({success:false,message:"Min ₦10"});
    const found = await findUserByEmailOrPhoneOrUid(to);
    if(!found) return res.json({success:false,message:"User not found"});
    const toUid = found.uid;
    if(toUid===req.uid) return res.json({success:false,message:"Cannot send to yourself"});
    // FIXED: atomic debit - if insufficient, transaction abort, no rollback wahala
    const debited = await changeWallet(req.uid, -amt);
    if(!debited) return res.json({success:false,message:"Insufficient balance"});
    await changeWallet(toUid, amt);
    await addHistory(req.uid,{title:`Sent to ${to}`, amount:-amt, type:"send", desc:`Sent to ${to}`});
    await addHistory(toUid,{title:`Received from ${req.email}`, amount:amt, type:"receive", desc:`Received from ${req.email}`});
    await notifyUser(toUid,"💰 Money Received",`You received ₦${amt.toLocaleString()}`);
    res.json({success:true,message:`Sent ₦${amt.toLocaleString()} successfully`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== PAYSTACK =====
async function handlePaystackVerify(req,res){
  try{
    const { reference } = req.body;
    if(!reference) return res.json({success:false,message:"Reference missing"});
    if(!PAYSTACK_SECRET) return res.status(500).json({success:false,message:"Paystack secret not set"});
    const r = await axios.get(`https://api.paystack.co/transaction/verify/${reference}`, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
    });
    const data = r.data.data;
    if(data.status !== "success") return res.json({success:false,message:"Payment not successful"});
    const amount = data.amount / 100;
    // FIXED: idempotency - same reference no fit credit twice, even if webhook + frontend both run
    const claimSnap = await db.ref(`paystackClaims/${reference}`).once("value");
    if(claimSnap.exists()) return res.json({success:true,message:"Already credited", amount});
    await db.ref(`paystackClaims/${reference}`).set({ uid: req.uid, amount, at: Date.now(), via: 'verify' });
    await changeWallet(req.uid, amount);
    await addHistory(req.uid,{title:"Wallet Top-up (Paystack)", amount, type:"topup", desc:`Paystack ${reference}`});
    await notifyUser(req.uid,"💰 Wallet Top-up",`₦${amount.toLocaleString()} added to your wallet`);
    res.json({success:true, message:`₦${amount.toLocaleString()} added`, amount});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.message || e.message}); }
}
app.post("/api/paystack/verify", authMiddleware, handlePaystackVerify);
app.post("/api/verify-payment", authMiddleware, handlePaystackVerify);
app.post("/api/verify-paystack", authMiddleware, async (req,res)=>{
  return res.status(404).json({success:false,message:"Use /api/paystack/verify"});
});

// ===== OPAY MANUAL TOP-UP =====
app.get("/api/opay/info", authMiddleware, async (req,res)=>{
  res.json({success:true, accountName: OPAY_ACCOUNT_NAME, accountNumber: OPAY_ACCOUNT_NUMBER, note:"Send money, then submit reference below"});
});
app.post("/api/opay/submit", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["amount","ref"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { amount, ref } = req.body;
    const id = Date.now().toString();
    await db.ref(`opayManual/${id}`).set({ uid: req.uid, email: req.email, amount: parseInt(amount), ref, status:"pending", at: Date.now() });
    await notifyUser(req.uid,"⏳ OPay Top-up Pending","Admin go confirm your OPay payment soon");
    res.json({success:true,message:"Submitted. Admin go confirm soon."});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== VTPASS =====
const vtHeaders = () => ({
  'api-key': VTPASS_API_KEY,
  'secret-key': VTPASS_SECRET_KEY,
  'Content-Type': 'application/json'
});
app.get("/api/vtpass/variations", authMiddleware, async (req,res)=>{
  try{
    const { serviceID } = req.query;
    if(!serviceID) return res.json({success:false,message:"serviceID missing"});
    const r = await axios.get(`${VTPASS_BASE}/service-variations?serviceID=${serviceID}`, { headers: vtHeaders() });
    res.json({success:true, data: r.data.content?.varations || r.data.content || []});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});
app.post("/api/vtpass/verify", authMiddleware, async (req,res)=>{
  try{
    const { billersCode, serviceID } = req.body;
    const r = await axios.post(`${VTPASS_BASE}/merchant-verify`, { billersCode, serviceID }, { headers: vtHeaders() });
    res.json({success:true, data: r.data.content});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});
app.post("/api/vtpass/pay", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["serviceID","billersCode","amount"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { serviceID, billersCode, variation_code, amount, phone } = req.body;
    const amt = parseInt(amount);
    // FIXED: atomic debit first, refund if VTpass fail
    const debited = await changeWallet(req.uid, -amt);
    if(!debited) return res.json({success:false,message:"Insufficient wallet balance"});
    const request_id = "CLEVELUP_" + Date.now();
    try{
      const r = await axios.post(`${VTPASS_BASE}/pay`, { request_id, serviceID, billersCode, variation_code, amount: amt, phone: phone || "" }, { headers: vtHeaders() });
      const content = r.data.content || {};
      if(r.data.code && r.data.code !== "000"){
        // ROLLBACK: refund if VTpass reject
        await changeWallet(req.uid, amt);
        return res.json({success:false,message:r.data.response_description || "VTpass failed - refunded"});
      }
      await addHistory(req.uid,{title:`Bill Payment - ${serviceID}`, amount:-amt, type:"bill", desc:`${serviceID} to ${billersCode}`});
      await db.ref(`billRequests`).push({ uid: req.uid, email: req.email, serviceID, billersCode, variation_code, amount: amt, request_id, status:"Success", at: Date.now() });
      await notifyUser(req.uid,"🧾 Bill Paid",`${serviceID} ₦${amt.toLocaleString()} successful`);
      res.json({success:true,message:"Bill paid successfully", data: content});
    }catch(vtErr){
      // ROLLBACK: refund if network fail
      await changeWallet(req.uid, amt);
      throw vtErr;
    }
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});
app.post("/api/vtpass/query", authMiddleware, async (req,res)=>{
  try{
    const { request_id } = req.body;
    const r = await axios.post(`${VTPASS_BASE}/requery`, { request_id }, { headers: vtHeaders() });
    res.json(r.data);
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== WITHDRAW - BOTH ROUTES (ALIAS FIX) =====
async function handleWithdraw(req,res){
  try{
    // FIXED: accept acct/acctName (frontend) OR accountNumber/accountName (backend)
    const amount = req.body.amount;
    const bank = req.body.bank;
    const accountNumber = req.body.accountNumber || req.body.acct;
    const accountName = req.body.accountName || req.body.acctName || "";
    if(!amount || !bank || !accountNumber) return res.json({success:false,message:"Missing: amount / bank / accountNumber"});
    const amt = parseInt(amount);
    if(!amt || amt < 500) return res.json({success:false,message:"Minimum withdraw ₦500"});
    const debited = await changeWallet(req.uid, -amt);
    if(!debited) return res.json({success:false,message:"Insufficient balance"});
    const id = Date.now().toString();
    await db.ref(`withdrawRequests/${id}`).set({ uid: req.uid, email: req.email, amount: amt, bank, accountNumber, accountName, status:"pending", at: Date.now() });
    await addHistory(req.uid,{title:"Withdraw Request", amount:-amt, type:"withdraw", desc:`Withdraw to ${bank} ${accountNumber}`});
    await notifyUser(req.uid,"⏳ Withdraw Requested",`₦${amt.toLocaleString()} withdraw go enter ${bank} soon`);
    res.json({success:true,message:"Withdraw requested. Admin go approve in 24-48h"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
}
app.post("/api/withdraw/request", authMiddleware, handleWithdraw);
app.post("/api/wallet/withdraw", authMiddleware, handleWithdraw);

// ===== ESCROW =====
app.post("/api/escrow/create", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["itemId","sellerId","amount"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { itemId, sellerId, amount } = req.body;
    const amt = parseInt(amount);
    if(sellerId === req.uid) return res.json({success:false,message:"Cannot buy your own item"});
    const debited = await changeWallet(req.uid, -amt);
    if(!debited) return res.json({success:false,message:"Insufficient balance"});
    const id = Date.now().toString();
    await db.ref(`escrowOrders/${id}`).set({ buyerId: req.uid, buyerEmail: req.email, sellerId, itemId, amount: amt, status:"held", at: Date.now() });
    await addHistory(req.uid,{title:"Escrow Held", amount:-amt, type:"escrow", desc:`Escrow for item ${itemId}`});
    await notifyUser(sellerId,"🛒 New Order",`Someone order your item for ₦${amt.toLocaleString()}. Ship am now!`);
    res.json({success:true,message:"Order created. Money dey held for escrow.", orderId: id});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/escrow/release", authMiddleware, async (req,res)=>{
  try{
    const { orderId } = req.body;
    if(!orderId) return res.json({success:false,message:"orderId missing"});
    const snap = await db.ref(`escrowOrders/${orderId}`).once("value");
    const order = snap.val();
    if(!order) return res.json({success:false,message:"Order not found"});
    if(order.buyerId !== req.uid && order.sellerId !== req.uid) return res.json({success:false,message:"Not your order"});
    if(order.status !== "held") return res.json({success:false,message:"Order already "+order.status});
    await changeWallet(order.sellerId, order.amount);
    await db.ref(`escrowOrders/${orderId}/status`).set("released");
    await addHistory(order.sellerId,{title:"Escrow Released", amount: order.amount, type:"sale", desc:`Sale for item ${order.itemId}`});
    await notifyUser(order.sellerId,"💰 Escrow Released",`₦${order.amount.toLocaleString()} don enter your wallet`);
    res.json({success:true,message:"Money released to seller"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/escrow/cancel", authMiddleware, async (req,res)=>{
  try{
    const { orderId } = req.body;
    const snap = await db.ref(`escrowOrders/${orderId}`).once("value");
    const order = snap.val();
    if(!order) return res.json({success:false,message:"Order not found"});
    if(order.status !== "held") return res.json({success:false,message:"Cannot cancel "+order.status});
    await changeWallet(order.buyerId, order.amount);
    await db.ref(`escrowOrders/${orderId}/status`).set("cancelled");
    await notifyUser(order.buyerId,"↩️ Order Cancelled",`₦${order.amount.toLocaleString()} refunded`);
    res.json({success:true,message:"Order cancelled, money refunded"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== REFERRAL =====
app.post("/api/referral/claim", authMiddleware, async (req,res)=>{
  try{
    const { code } = req.body;
    if(!code) return res.json({success:false,message:"Referral code missing"});
    const usersSnap = await db.ref("users").once("value");
    const users = usersSnap.val()||{};
    let referrerUid = null;
    for(let uid in users){ if(users[uid].referralCode === code || users[uid].uid === code) referrerUid = uid; }
    if(!referrerUid) return res.json({success:false,message:"Invalid code"});
    if(referrerUid === req.uid) return res.json({success:false,message:"Cannot refer yourself"});
    const claimSnap = await db.ref(`referralClaims/${req.uid}`).once("value");
    if(claimSnap.exists()) return res.json({success:false,message:"Already claimed"});
    await db.ref(`referralClaims/${req.uid}`).set({ referrer: referrerUid, at: Date.now() });
    await db.ref(`referrals/${referrerUid}`).push({ newUser: req.uid, email: req.email, at: Date.now() });
    const bonus = 100;
    await changeWallet(referrerUid, bonus);
    await addHistory(referrerUid,{title:"Referral Bonus", amount: bonus, type:"referral", desc:`Referral from ${req.email}`});
    await notifyUser(referrerUid,"🎁 Referral Bonus",`You earn ₦${bonus} from referral!`);
    res.json({success:true,message:`Referral claimed. Referrer earn ₦${bonus}`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== ADMIN =====
app.get("/api/admin/stats", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const [usersSnap, ordersSnap, withdrawSnap] = await Promise.all([
      db.ref("users").once("value"),
      db.ref("escrowOrders").once("value"),
      db.ref("withdrawRequests").once("value")
    ]);
    const users = usersSnap.val()||{};
    const orders = ordersSnap.val()||{};
    const withdraws = withdrawSnap.val()||{};
    let totalWallet = 0;
    for(let k in users) totalWallet += Number(users[k].wallet || 0);
    const pendingWithdraws = Object.values(withdraws).filter(w=>w.status==="pending").length;
    res.json({success:true, totalUsers: Object.keys(users).length, totalWallet, totalOrders: Object.keys(orders).length, pendingWithdraws, users});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const snap = await db.ref("users").once("value");
    const users = snap.val()||{};
    const list = Object.keys(users).map(uid=>({ uid, ...users[uid], wallet: Number(users[uid].wallet || 0) }));
    res.json({success:true, users: list});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/give-money", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid, amount, reason } = req.body;
    const amt = parseInt(amount);
    if(!uid || !amt) return res.json({success:false,message:"uid + amount needed"});
    await changeWallet(uid, amt);
    await addHistory(uid,{title:"Admin Bonus", amount: amt, type:"bonus", desc: reason || "Admin gave money"});
    await notifyUser(uid,"💰 Admin Bonus",`Admin give you ₦${amt.toLocaleString()} - ${reason||""}`);
    res.json({success:true,message:`Gave ₦${amt.toLocaleString()}`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/ban", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid, reason } = req.body;
    if(!uid) return res.json({success:false,message:"uid missing"});
    await db.ref(`banned/${uid}`).set({ reason: reason||"Banned by admin", at: Date.now(), by: req.uid });
    res.json({success:true,message:"User banned"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/unban", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid } = req.body;
    await db.ref(`banned/${uid}`).remove();
    res.json({success:true,message:"User unbanned"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/make-admin", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid } = req.body;
    await db.ref(`users/${uid}/isAdmin`).set(true);
    res.json({success:true,message:"User now admin"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/remove-admin", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid } = req.body;
    await db.ref(`users/${uid}/isAdmin`).set(false);
    res.json({success:true,message:"Admin removed"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/withdraw/approve", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { id } = req.body;
    const snap = await db.ref(`withdrawRequests/${id}`).once("value");
    if(!snap.exists()) return res.json({success:false,message:"Withdraw not found"});
    await db.ref(`withdrawRequests/${id}/status`).set("approved");
    await notifyUser(snap.val().uid,"✅ Withdraw Approved",`Your ₦${snap.val().amount.toLocaleString()} withdraw don approve`);
    res.json({success:true,message:"Withdraw approved"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/withdraw/reject", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { id } = req.body;
    const snap = await db.ref(`withdrawRequests/${id}`).once("value");
    if(!snap.exists()) return res.json({success:false,message:"Withdraw not found"});
    const wd = snap.val();
    await changeWallet(wd.uid, wd.amount); // refund
    await db.ref(`withdrawRequests/${id}/status`).set("rejected");
    await notifyUser(wd.uid,"❌ Withdraw Rejected",`Your ₦${wd.amount.toLocaleString()} withdraw reject, money refunded`);
    res.json({success:true,message:"Withdraw rejected + refunded"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/opay/approve", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { id } = req.body;
    const snap = await db.ref(`opayManual/${id}`).once("value");
    if(!snap.exists()) return res.json({success:false,message:"Not found"});
    const d = snap.val();
    if(d.status === "approved") return res.json({success:false,message:"Already approved"});
    await changeWallet(d.uid, d.amount);
    await db.ref(`opayManual/${id}/status`).set("approved");
    await addHistory(d.uid,{title:"OPay Top-up", amount: d.amount, type:"topup", desc:`OPay ${d.ref}`});
    await notifyUser(d.uid,"💰 OPay Top-up Approved",`₦${d.amount.toLocaleString()} added`);
    res.json({success:true,message:"OPay approved"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/broadcast", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { title, body } = req.body;
    if(!title || !body) return res.json({success:false,message:"title + body needed"});
    const usersSnap = await db.ref("users").once("value");
    const users = usersSnap.val()||{};
    for(let uid in users){ await notifyUser(uid, title, body, { type:"broadcast" }); }
    await db.ref(`broadcasts`).push({ title, body, by: req.uid, at: Date.now() });
    res.json({success:true,message:`Broadcast sent to ${Object.keys(users).length} users`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/delete-post", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { id } = req.body;
    await db.ref(`posts/${id}`).remove();
    res.json({success:true,message:"Post deleted"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/delete-market", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { id } = req.body;
    await db.ref(`marketplace/${id}`).remove();
    res.json({success:true,message:"Market item deleted"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/admin/opay/list", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const snap = await db.ref("opayManual").once("value");
    const data = snap.val() || {};
    const list = Object.keys(data).map(id=>({id, ...data[id]}));
    res.json({success:true, list: list.reverse()});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/admin/withdraw/list", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const snap = await db.ref("withdrawRequests").once("value");
    const data = snap.val() || {};
    const list = Object.keys(data).map(id=>({id, ...data[id]}));
    res.json({success:true, list: list.reverse()});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== 404 =====
app.use((req,res)=> res.status(404).json({success:false,message:"Route not found: "+req.path}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 ClevelUp Backend running on port ${PORT}`);
  console.log(`Health: http://localhost:${PORT}/health`);
});
