
// ===== CLEVELUP BACKEND - FINAL FIXED - Render =====
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const axios = require("axios");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");

const app = express();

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

// ===== ENV =====
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";
const VTPASS_API_KEY = process.env.VTPASS_API_KEY || "";
const VTPASS_PUBLIC_KEY = process.env.VTPASS_PUBLIC_KEY || "";
const VTPASS_BASE = process.env.VTPASS_BASE || "https://sandbox.vtpass.com/api";
const OPAY_ACCOUNT_NAME = process.env.OPAY_ACCOUNT_NAME || "ClevelUp";
const OPAY_ACCOUNT_NUMBER = process.env.OPAY_ACCOUNT_NUMBER || "";

// ===== Firebase Admin - FIXED: No Crash If No Service Account =====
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
app.use("/api", needDb);

// ===== Helpers =====
function validate(body, fields){
  for(let f of fields){
    if(body[f] === undefined || body[f] === null || body[f] === ""){
      return f;
    }
  }
  return null;
}
async function getWallet(uid){
  const snap = await db.ref(`wallets/${uid}`).once("value");
  let w = snap.val();
  if(!w){ w = {balance:0, history:[]}; await db.ref(`wallets/${uid}`).set(w); }
  return w;
}
async function getUser(uid){
  const snap = await db.ref(`users/${uid}`).once("value");
  return snap.val() || null;
}
async function addHistory(uid, entry){
  const ref = db.ref(`wallets/${uid}/history`);
  const snap = await ref.once("value");
  let h = snap.val() || [];
  if(!Array.isArray(h)) h = Object.values(h);
  h.unshift({...entry, at: Date.now()});
  await ref.set(h.slice(0,50));
  await db.ref(`transactions/${uid}`).push({...entry, createdAt: Date.now(), status:"Success"});
}
async function notifyUser(toUid, title, body, extra={}){
  await db.ref(`notifications/${toUid}`).push({title, body, ...extra, read:false, at: Date.now()});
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

// ===== Auth Middleware - FIXED =====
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

// ===== Root + Health - NO DB NEEDED =====
app.get("/", (req,res)=> res.json({success:true, message:"ClevelUp Backend is live ✅", firebase: !!db}));
app.get("/health", (req,res)=> res.json({success:true, status:"ok", firebase: !!db, uptime: process.uptime(), time: new Date().toISOString()}));

// ===== WALLET =====
app.get("/api/wallet/me", authMiddleware, async (req,res)=>{
  try{
    const w = await getWallet(req.uid);
    let history = w.history || [];
    if(!Array.isArray(history)) history = Object.values(history);
    res.json({success:true, balance: w.balance||0, history});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

app.post("/api/wallet/send", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["to","amount"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const {to, amount} = req.body;
    const amt = parseInt(amount);
    if(!amt || amt<10) return res.json({success:false,message:"Min ₦10"});
    const found = await findUserByEmailOrPhoneOrUid(to);
    if(!found) return res.json({success:false,message:"User not found"});
    const toUid = found.uid;
    if(toUid===req.uid) return res.json({success:false,message:"Cannot send to yourself"});
    const senderW = await getWallet(req.uid);
    if((senderW.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`wallets/${req.uid}/balance`).set((senderW.balance||0)-amt);
    const recvW = await getWallet(toUid);
    await db.ref(`wallets/${toUid}/balance`).set((recvW.balance||0)+amt);
    await addHistory(req.uid,{title:`Sent to ${to}`, amount:-amt, type:"send", desc:`Sent to ${to}`});
    await addHistory(toUid,{title:`Received from ${req.email}`, amount:amt, type:"receive", desc:`Received from ${req.email}`});
    await notifyUser(toUid,"💰 Money Received",`You received ₦${amt.toLocaleString()}`);
    res.json({success:true,message:`Sent ₦${amt.toLocaleString()} successfully`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== PAYSTACK =====
app.post("/api/paystack/verify", authMiddleware, async (req,res)=>{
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
    const claimSnap = await db.ref(`paystackClaims/${reference}`).once("value");
    if(claimSnap.exists()) return res.json({success:true,message:"Already credited", amount});
    await db.ref(`paystackClaims/${reference}`).set({ uid: req.uid, amount, at: Date.now() });
    const w = await getWallet(req.uid);
    await db.ref(`wallets/${req.uid}/balance`).set((w.balance||0)+amount);
    await addHistory(req.uid,{title:"Wallet Top-up (Paystack)", amount, type:"topup", desc:`Paystack ${reference}`});
    await notifyUser(req.uid,"💰 Wallet Top-up",`₦${amount.toLocaleString()} added to your wallet`);
    res.json({success:true, message:`₦${amount.toLocaleString()} added`, amount});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.message || e.message}); }
});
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

// ===== VTPASS - BILLS =====
app.get("/api/vtpass/variations", authMiddleware, async (req,res)=>{
  try{
    const { serviceID } = req.query;
    if(!serviceID) return res.json({success:false,message:"serviceID missing"});
    const r = await axios.get(`${VTPASS_BASE}/service-variations?serviceID=${serviceID}`, {
      headers: { 'api-key': VTPASS_API_KEY, 'public-key': VTPASS_PUBLIC_KEY }
    });
    res.json({success:true, data: r.data.content?.varations || r.data.content || []});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});
app.post("/api/vtpass/verify", authMiddleware, async (req,res)=>{
  try{
    const { billersCode, serviceID } = req.body;
    const r = await axios.post(`${VTPASS_BASE}/merchant-verify`, { billersCode, serviceID }, {
      headers: { 'api-key': VTPASS_API_KEY, 'public-key': VTPASS_PUBLIC_KEY }
    });
    res.json({success:true, data: r.data.content});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});
app.post("/api/vtpass/pay", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["serviceID","billersCode","amount"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { serviceID, billersCode, variation_code, amount, phone } = req.body;
    const amt = parseInt(amount);
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false,message:"Insufficient wallet balance"});
    const request_id = "CLEVELUP_" + Date.now();
    const r = await axios.post(`${VTPASS_BASE}/pay`, { request_id, serviceID, billersCode, variation_code, amount: amt, phone: phone || "" }, {
      headers: { 'api-key': VTPASS_API_KEY, 'public-key': VTPASS_PUBLIC_KEY }
    });
    const content = r.data.content || {};
    if(r.data.code && r.data.code !== "000"){
      return res.json({success:false,message:r.data.response_description || "VTpass failed"});
    }
    await db.ref(`wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    await addHistory(req.uid,{title:`Bill Payment - ${serviceID}`, amount:-amt, type:"bill", desc:`${serviceID} to ${billersCode}`});
    await db.ref(`billRequests`).push({ uid: req.uid, email: req.email, serviceID, billersCode, variation_code, amount: amt, request_id, status:"Success", at: Date.now() });
    await notifyUser(req.uid,"🧾 Bill Paid",`${serviceID} ₦${amt.toLocaleString()} successful`);
    res.json({success:true,message:"Bill paid successfully", data: content});
  }catch(e){ res.status(500).json({success:false,message:e.response?.data?.response_description || e.message}); }
});

// ===== WITHDRAW =====
app.post("/api/withdraw/request", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["amount","bank","accountNumber"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { amount, bank, accountNumber, accountName } = req.body;
    const amt = parseInt(amount);
    if(!amt || amt < 500) return res.json({success:false,message:"Minimum withdraw ₦500"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    const id = Date.now().toString();
    await db.ref(`withdrawRequests/${id}`).set({ uid: req.uid, email: req.email, amount: amt, bank, accountNumber, accountName: accountName||"", status:"pending", at: Date.now() });
    await addHistory(req.uid,{title:"Withdraw Request", amount:-amt, type:"withdraw", desc:`Withdraw to ${bank} ${accountNumber}`});
    await notifyUser(req.uid,"⏳ Withdraw Requested",`₦${amt.toLocaleString()} withdraw go enter ${bank} soon`);
    res.json({success:true,message:"Withdraw requested. Admin go approve in 24-48h"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== ESCROW / ORDERS =====
app.post("/api/escrow/create", authMiddleware, async (req,res)=>{
  try{
    const missing = validate(req.body, ["itemId","sellerId","amount"]);
    if(missing) return res.json({success:false,message:"Missing: "+missing});
    const { itemId, sellerId, amount } = req.body;
    const amt = parseInt(amount);
    if(sellerId === req.uid) return res.json({success:false,message:"Cannot buy your own item"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`wallets/${req.uid}/balance`).set((w.balance||0)-amt);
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
    const sellerW = await getWallet(order.sellerId);
    await db.ref(`wallets/${order.sellerId}/balance`).set((sellerW.balance||0)+order.amount);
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
    const buyerW = await getWallet(order.buyerId);
    await db.ref(`wallets/${order.buyerId}/balance`).set((buyerW.balance||0)+order.amount);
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
    const refW = await getWallet(referrerUid);
    await db.ref(`wallets/${referrerUid}/balance`).set((refW.balance||0)+bonus);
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
    const walletsSnap = await db.ref("wallets").once("value");
    const wallets = walletsSnap.val()||{};
    for(let k in wallets) totalWallet += (wallets[k].balance||0);
    const pendingWithdraws = Object.values(withdraws).filter(w=>w.status==="pending").length;
    res.json({success:true, totalUsers: Object.keys(users).length, totalWallet, totalOrders: Object.keys(orders).length, pendingWithdraws, users});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const snap = await db.ref("users").once("value");
    const users = snap.val()||{};
    const walletsSnap = await db.ref("wallets").once("value");
    const wallets = walletsSnap.val()||{};
    const list = Object.keys(users).map(uid=>({ uid, ...users[uid], wallet: wallets[uid]?.balance || 0 }));
    res.json({success:true, users: list});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.post("/api/admin/give-money", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const { uid, amount, reason } = req.body;
    const amt = parseInt(amount);
    if(!uid || !amt) return res.json({success:false,message:"uid + amount needed"});
    const w = await getWallet(uid);
    await db.ref(`wallets/${uid}/balance`).set((w.balance||0)+amt);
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
    const w = await getWallet(wd.uid);
    await db.ref(`wallets/${wd.uid}/balance`).set((w.balance||0)+wd.amount);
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
    const w = await getWallet(d.uid);
    await db.ref(`wallets/${d.uid}/balance`).set((w.balance||0)+d.amount);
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

// ===== ADMIN LISTS - ADDED FOR YOU ✅ =====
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

app.post("/api/wallet/me", authMiddleware, async (req,res)=>{
  const w = await getWallet(req.uid);
  res.json({success:true, balance: w.balance||0, history: w.history||[]});
});

// ===== 404 =====
app.use((req,res)=> res.status(404).json({success:false,message:"Route not found: "+req.path}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 ClevelUp Backend running on port ${PORT}`);
  console.log(`Health: http://localhost:${PORT}/health`);
});
