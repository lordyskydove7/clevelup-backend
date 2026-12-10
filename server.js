// ClevelUp Backend - FINAL STANDARD - Render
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
  "https://clevelup.netlify.app",
  "https://clevelup.vercel.app",
  "http://localhost:3000",
  "http://localhost:5500"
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

// ===== Firebase Admin =====
let serviceAccount = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try { serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch(e){ console.error("❌ FIREBASE_SERVICE_ACCOUNT parse error", e.message); }
}
if (serviceAccount) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL || "https://clevelup-d1778-default-rtdb.firebaseio.com"
  });
  console.log("✅ Firebase Admin initialized");
} else {
  console.log("⚠️ No service account - running without Firebase");
}
const db = admin.database();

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
  const snap = await db.ref(`clevelup/wallets/${uid}`).once("value");
  let w = snap.val();
  if(!w){ w = {balance:0, history:[]}; await db.ref(`clevelup/wallets/${uid}`).set(w); }
  return w;
}
async function addHistory(uid, entry){
  const ref = db.ref(`clevelup/wallets/${uid}/history`);
  const snap = await ref.once("value");
  let h = snap.val() || [];
  if(!Array.isArray(h)) h = Object.values(h);
  h.unshift({...entry, at: Date.now()});
  await ref.set(h.slice(0,50));
  await db.ref(`clevelup/transactions/${uid}`).push({...entry, createdAt: Date.now(), status:"Success"});
}
async function notifyUser(toUid, title, body, extra={}){
  await db.ref(`clevelup/notifications/${toUid}`).push({title, body, ...extra, read:false, at: Date.now()});
}

// ===== Auth Middleware =====
async function authMiddleware(req,res,next){
  const header = req.headers.authorization || "";
  const token = header.replace("Bearer ","");
  if(!token) return res.status(401).json({success:false,message:"No token"});
  try{
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    req.email = decoded.email || "";
    const banSnap = await db.ref(`clevelup/banned/${req.uid}`).once("value");
    if(banSnap.exists()){
      return res.status(403).json({success:false,message:"Your account is banned: "+(banSnap.val().reason||"")});
    }
    next();
  }catch(e){ return res.status(401).json({success:false,message:"Invalid token"}); }
}
async function adminMiddleware(req,res,next){
  const snap = await db.ref(`clevelup/admins/${req.uid}`).once("value");
  const user = await admin.auth().getUser(req.uid).catch(()=>null);
  const isAdminClaim = user && user.customClaims && user.customClaims.admin === true;
  if(snap.exists() || isAdminClaim) return next();
  return res.status(403).json({success:false,message:"Not admin"});
}

// ===== Root + Health =====
app.get("/", (req,res)=> res.json({success:true, message:"ClevelUp Backend is live ✅"}));
app.get("/health", (req,res)=> res.json({success:true, status:"ok", uptime: process.uptime(), time: new Date().toISOString()}));

// ===== Wallet =====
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
    let toUid = to;
    const usersSnap = await db.ref("clevelup/users").once("value");
    const users = usersSnap.val()||{};
    const found = Object.values(users).find(u=>u.phone===to || u.uid===to || u.email===to);
    if(found) toUid = found.uid;
    if(toUid===req.uid) return res.json({success:false,message:"Cannot send to yourself"});
    const senderW = await getWallet(req.uid);
    if((senderW.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((senderW.balance||0)-amt);
    const recvW = await getWallet(toUid);
    await db.ref(`clevelup/wallets/${toUid}/balance`).set((recvW.balance||0)+amt);
    await addHistory(req.uid,{title:`Sent to ${to}`, amount:-amt, type:"send", desc:`Sent to ${to}`});
    await addHistory(toUid,{title:`Received from ${req.email}`, amount:amt, type:"receive", desc:`Received from ${req.email}`});
    await notifyUser(toUid,"💰 Money Received",`You received ₦${amt.toLocaleString()}`);
    res.json({success:true,message:`Sent ₦${amt.toLocaleString()} successfully`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});// ===== Paystack Verify - Both endpoint names =====
async function verifyPaystackHandler(req,res){
  try{
    const {reference, amount} = req.body;
    if(!reference) return res.json({success:false,message:"No reference"});
    const secret = process.env.PAYSTACK_SECRET || process.env.PAYSTACK_SECRET_KEY;
    if(!secret) return res.json({success:false,message:"Paystack secret not set on server"});
    const verify = await axios.get(`https://api.paystack.co/transaction/verify/${reference}`,{headers:{Authorization:`Bearer ${secret}`}});
    const data = verify.data.data;
    if(data.status !== "success") return res.json({success:false,message:"Payment not successful"});
    const paidAmount = data.amount/100;
    if(amount && Number(amount) !== paidAmount) return res.json({success:false,message:"Amount mismatch"});
    const usedSnap = await db.ref(`clevelup/usedRefs/${reference}`).once("value");
    if(usedSnap.exists()) return res.json({success:true,message:"Already credited"});
    await db.ref(`clevelup/usedRefs/${reference}`).set({uid:req.uid, at:Date.now()});
    const w = await getWallet(req.uid);
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)+paidAmount);
    await addHistory(req.uid,{title:"Wallet Topup - Paystack", amount:paidAmount, type:"topup", desc:"Paystack - "+reference, reference});
    await db.ref("clevelup/topups").push({uid:req.uid, email:req.email, amount:paidAmount, reference, at:Date.now()});
    res.json({success:true,message:`₦${paidAmount.toLocaleString()} added`, balance:(w.balance||0)+paidAmount});
  }catch(e){ console.error(e.response?.data||e.message); res.status(500).json({success:false,message:"Verify failed"}); }
}
app.post("/api/paystack/verify", authMiddleware, verifyPaystackHandler);
app.post("/api/verify-paystack", authMiddleware, verifyPaystackHandler);

// Paystack Webhook - Auto credit even if user close app
app.post("/api/paystack-webhook", express.raw({type:'application/json'}), async (req,res)=>{
  try{
    const event = JSON.parse(req.body.toString());
    if(event.event === 'charge.success'){
      const data = event.data;
      const reference = data.reference;
      const amount = data.amount/100;
      const email = data.customer.email;
      const used = await db.ref(`clevelup/usedRefs/${reference}`).once("value");
      if(used.exists()) return res.sendStatus(200);
      const usersSnap = await db.ref('clevelup/users').orderByChild('email').equalTo(email).once('value');
      if(!usersSnap.exists()) return res.sendStatus(200);
      const uid = Object.keys(usersSnap.val())[0];
      await db.ref(`clevelup/usedRefs/${reference}`).set({uid, amount, at:Date.now()});
      const oldBal = await getWallet(uid);
      await db.ref(`clevelup/wallets/${uid}/balance`).set((oldBal.balance||0)+amount);
      await addHistory(uid,{title:"Wallet Topup - Paystack Webhook", amount, type:"topup", desc:"Paystack Webhook - "+reference});
    }
    res.sendStatus(200);
  }catch(e){ res.sendStatus(200); }
});

// ===== Orders (Normal) =====
app.get("/api/orders/me", authMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/orders").once("value");
  const all = snap.val()||{};
  const mine = Object.entries(all).map(([id,v])=>({id,...v})).filter(o=>o.byUid===req.uid);
  res.json({success:true, orders:mine});
});
app.post("/api/orders", authMiddleware, async (req,res)=>{
  try{
    const {items, total} = req.body;
    const tot = parseInt(total);
    if(!tot) return res.json({success:false,message:"Invalid total"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < tot) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-tot);
    await addHistory(req.uid,{title:"Order Payment", amount:-tot, type:"order", desc:"Order Payment"});
    const ref = await db.ref("clevelup/orders").push({byUid:req.uid, byEmail:req.email, items, total:tot, status:"PENDING", createdAt:Date.now()});
    res.json({success:true, message:"Order created", id:ref.key});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});// ===== ESCROW - REAL MONEY HOLD =====
app.post("/api/escrow/create", authMiddleware, async (req,res)=>{
  try{
    const {items, total, sellerUid, sellerName} = req.body;
    const tot = parseInt(total);
    if(!tot || !items) return res.json({success:false,message:"Invalid order"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < tot) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-tot);
    await addHistory(req.uid,{title:"Escrow HOLD - Market Order", amount:-tot, type:"escrow", desc:"Escrow HOLD - Money dey hold for ClevelUp"});
    const orderRef = await db.ref("clevelup/escrowOrders").push({
      buyerUid: req.uid,
      buyerEmail: req.email,
      sellerUid: sellerUid || items[0]?.seller || "",
      sellerName: sellerName || items[0]?.sellerName || "Seller",
      items, total: tot, status: "held",
      createdAt: Date.now(),
      releaseAt: Date.now() + 48*60*60*1000,
      disputeReason: ""
    });
    if(sellerUid) await notifyUser(sellerUid, "🛒 New Order - Escrow", `New order ₦${tot.toLocaleString()} - Money dey HOLD. Send item now!`);
    res.json({success:true, message:"Paid! Money dey HOLD 🔒", id: orderRef.key});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

app.get("/api/escrow/me", authMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/escrowOrders").once("value");
  const all = snap.val()||{};
  const mine = Object.entries(all).map(([id,v])=>({id,...v})).filter(o=>o.buyerUid===req.uid || o.sellerUid===req.uid).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
  res.json({success:true, orders:mine});
});

app.post("/api/escrow/:id/confirm", authMiddleware, async (req,res)=>{
  const snap = await db.ref(`clevelup/escrowOrders/${req.params.id}`).once("value");
  const o = snap.val();
  if(!o) return res.json({success:false,message:"Order not found"});
  if(o.buyerUid !== req.uid) return res.json({success:false,message:"Only buyer fit confirm"});
  if(o.status !== "held") return res.json({success:false,message:"Order no longer held: "+o.status});
  await db.ref(`clevelup/escrowOrders/${req.params.id}/status`).set("released");
  await db.ref(`clevelup/escrowOrders/${req.params.id}/releasedAt`).set(Date.now());
  const sellerW = await getWallet(o.sellerUid);
  await db.ref(`clevelup/wallets/${o.sellerUid}/balance`).set((sellerW.balance||0)+o.total);
  await addHistory(o.sellerUid,{title:"Escrow Released - Sale", amount:o.total, type:"escrow", desc:"Escrow Released - Order "+req.params.id});
  await notifyUser(o.sellerUid, "✅ Escrow Released", `₦${o.total.toLocaleString()} don enter your wallet`);
  res.json({success:true, message:"✅ Released to seller"});
});

app.post("/api/escrow/:id/dispute", authMiddleware, async (req,res)=>{
  const {reason} = req.body;
  const snap = await db.ref(`clevelup/escrowOrders/${req.params.id}`).once("value");
  const o = snap.val();
  if(!o) return res.json({success:false,message:"Order not found"});
  if(o.buyerUid !== req.uid) return res.json({success:false,message:"Only buyer fit dispute"});
  if(o.status !== "held") return res.json({success:false,message:"Order no longer held"});
  if(Date.now() > o.releaseAt) return res.json({success:false,message:"48hrs don pass, auto-release don happen"});
  await db.ref(`clevelup/escrowOrders/${req.params.id}`).update({status:"disputed", disputeReason:reason||"", disputedAt:Date.now()});
  res.json({success:true, message:"⚠️ Dispute opened. Admin go review."});
});

app.post("/api/admin/escrow/:id/resolve", authMiddleware, adminMiddleware, async (req,res)=>{
  const {action} = req.body;
  const snap = await db.ref(`clevelup/escrowOrders/${req.params.id}`).once("value");
  const o = snap.val();
  if(!o) return res.json({success:false,message:"Order not found"});
  if(o.status !== "disputed") return res.json({success:false,message:"Order no be disputed"});
  if(action === "refund"){
    await db.ref(`clevelup/escrowOrders/${req.params.id}/status`).set("refunded");
    const buyerW = await getWallet(o.buyerUid);
    await db.ref(`clevelup/wallets/${o.buyerUid}/balance`).set((buyerW.balance||0)+o.total);
    await addHistory(o.buyerUid,{title:"Escrow Refund", amount:o.total, type:"refund", desc:"Escrow Refund - Dispute won"});
    await notifyUser(o.buyerUid, "↩️ Refund Done", `₦${o.total.toLocaleString()} don return to your wallet`);
    return res.json({success:true, message:"Refunded to buyer"});
  }
  if(action === "release"){
    await db.ref(`clevelup/escrowOrders/${req.params.id}/status`).set("released");
    const sellerW = await getWallet(o.sellerUid);
    await db.ref(`clevelup/wallets/${o.sellerUid}/balance`).set((sellerW.balance||0)+o.total);
    await addHistory(o.sellerUid,{title:"Escrow Released - Admin", amount:o.total, type:"escrow", desc:"Escrow Released by Admin"});
    return res.json({success:true, message:"Released to seller"});
  }
  res.json({success:false,message:"Use action: refund or release"});
});

async function doAutoRelease(){
  const snap = await db.ref("clevelup/escrowOrders").once("value");
  const all = snap.val()||{};
  let released = 0;
  for(let id in all){
    let o = all[id];
    if(o.status==="held" && Date.now() > o.releaseAt){
      await db.ref(`clevelup/escrowOrders/${id}/status`).set("auto-released");
      const sellerW = await getWallet(o.sellerUid);
      await db.ref(`clevelup/wallets/${o.sellerUid}/balance`).set((sellerW.balance||0)+o.total);
      await addHistory(o.sellerUid,{title:"Escrow Auto-Released", amount:o.total, type:"escrow", desc:"Auto-release after 48hrs"});
      released++;
    }
  }
  return released;
}
app.post("/api/escrow/auto-release", async (req,res)=>{ const r = await doAutoRelease(); res.json({success:true, released:r}); });
app.get("/api/escrow/auto-release", async (req,res)=>{ const r = await doAutoRelease(); res.json({success:true, released:r}); });// ===== VTPASS - AUTOMATIC BILLS =====
const VTPASS_BASE = process.env.VTPASS_BASE_URL || "https://sandbox.vtpass.com/api";
const VTPASS_API_KEY = process.env.VTPASS_API_KEY;
const VTPASS_SECRET_KEY = process.env.VTPASS_SECRET_KEY;
const VTPASS_PUBLIC_KEY = process.env.VTPASS_PUBLIC_KEY;

function vtpassHeaders(){
  return {
    "api-key": VTPASS_API_KEY,
    "secret-key": VTPASS_SECRET_KEY,
    "Content-Type": "application/json"
  };
}
function makeRequestId(){
  return Date.now().toString() + Math.floor(Math.random()*10000).toString();
}

// 1. Get Wallet Balance from VTPass - Check if you get money for VTPass
app.get("/api/vtpass/balance", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const r = await axios.post(`${VTPASS_BASE}/balance`, {}, {headers: vtpassHeaders()});
    res.json({success:true, data:r.data});
  }catch(e){ res.status(500).json({success:false, message:e.response?.data?.message||e.message}); }
});

// 2. Get Variations - e.g Data plans for MTN, DSTV bouquets
app.post("/api/vtpass/variations", authMiddleware, async (req,res)=>{
  try{
    const {serviceID} = req.body;
    const r = await axios.post(`${VTPASS_BASE}/service-variations`, {serviceID}, {headers: vtpassHeaders()});
    res.json({success:true, data:r.data.content.variations});
  }catch(e){ res.status(500).json({success:false, message:e.response?.data?.message||e.message}); }
});

// 3. Buy Airtime - MTN, GLO, AIRTEL, 9MOBILE
app.post("/api/vtpass/airtime", authMiddleware, async (req,res)=>{
  try{
    const {serviceID, phone, amount} = req.body; // serviceID: mtn, glo, airtel, etisalat
    const amt = parseInt(amount);
    if(!serviceID || !phone || !amt) return res.json({success:false, message:"Fill service, phone, amount"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false, message:"Insufficient balance"});

    // Deduct first - HOLD
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    const request_id = makeRequestId();

    const r = await axios.post(`${VTPASS_BASE}/pay`, {
      request_id, serviceID, billersCode: phone, variation_code: "", amount: amt, phone
    }, {headers: vtpassHeaders()});

    if(r.data.code === "000"){
      await addHistory(req.uid,{title:`Airtime - ${serviceID} ${phone}`, amount:-amt, type:"bill", desc:`VTPass Airtime - ${r.data.content.transactions.transactionId}`});
      await db.ref("clevelup/bills").push({byUid:req.uid, byEmail:req.email, target:phone, provider:serviceID, amount:amt, type:"AIRTIME", status:"DELIVERED", vtpassRef:request_id, createdAt:Date.now()});
      return res.json({success:true, message:`✅ ₦${amt} Airtime sent to ${phone}`});
    } else {
      // Refund if VTPass fail
      const w2 = await getWallet(req.uid);
      await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w2.balance||0)+amt);
      await addHistory(req.uid,{title:"Airtime Refund", amount:amt, type:"refund", desc:"VTPass failed"});
      return res.json({success:false, message:"VTPass failed: "+r.data.response_description});
    }
  }catch(e){ res.status(500).json({success:false, message:e.response?.data?.response_description||e.message}); }
});

// 4. Buy Data - variation_code na plan ID from /variations
app.post("/api/vtpass/data", authMiddleware, async (req,res)=>{
  try{
    const {serviceID, phone, variation_code, amount} = req.body; // serviceID: mtn-data, glo-data, airtel-data, etisalat-data
    const amt = parseInt(amount);
    if(!serviceID || !phone || !variation_code) return res.json({success:false, message:"Fill all"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false, message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    const request_id = makeRequestId();
    const r = await axios.post(`${VTPASS_BASE}/pay`, {
      request_id, serviceID, billersCode: phone, variation_code, amount: amt, phone
    }, {headers: vtpassHeaders()});
    if(r.data.code === "000"){
      await addHistory(req.uid,{title:`Data - ${serviceID} ${phone}`, amount:-amt, type:"bill", desc:`VTPass Data - ${request_id}`});
      return res.json({success:true, message:"✅ Data sent"});
    } else {
      const w2 = await getWallet(req.uid);
      await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w2.balance||0)+amt);
      return res.json({success:false, message:"Failed: "+r.data.response_description});
    }
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// 5. Verify Meter / Smartcard - Before you pay
app.post("/api/vtpass/verify", authMiddleware, async (req,res)=>{
  try{
    const {serviceID, billersCode, type} = req.body; // e.g ikedc, dstv, gotv
    const r = await axios.post(`${VTPASS_BASE}/merchant-verify`, {serviceID, billersCode, type: type||"prepaid"}, {headers: vtpassHeaders()});
    res.json({success:true, data:r.data.content});
  }catch(e){ res.status(500).json({success:false, message:e.response?.data?.response_description||e.message}); }
});

// 6. Pay Electricity / Cable
app.post("/api/vtpass/pay-bill", authMiddleware, async (req,res)=>{
  try{
    const {serviceID, billersCode, variation_code, amount, phone, type} = req.body;
    // serviceID: ikedc, ekedc, aedc, dstv, gotv, startimes
    const amt = parseInt(amount);
    if(!serviceID || !billersCode || !amt) return res.json({success:false, message:"Fill all"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false, message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    const request_id = makeRequestId();
    const r = await axios.post(`${VTPASS_BASE}/pay`, {
      request_id, serviceID, billersCode, variation_code: variation_code||"", amount: amt, phone: phone||"", type: type||""
    }, {headers: vtpassHeaders()});
    if(r.data.code === "000"){
      await addHistory(req.uid,{title:`Bill - ${serviceID} ${billersCode}`, amount:-amt, type:"bill", desc:`VTPass - ${request_id}`});
      await db.ref("clevelup/bills").push({byUid:req.uid, byEmail:req.email, target:billersCode, provider:serviceID, amount:amt, type:"BILL", status:"DELIVERED", vtpassRef:request_id, createdAt:Date.now()});
      return res.json({success:true, message:"✅ Bill paid! Token: "+(r.data.content?.purchased_code||"Check SMS")});
    } else {
      const w2 = await getWallet(req.uid);
      await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w2.balance||0)+amt);
      return res.json({success:false, message:"Failed: "+r.data.response_description});
    }
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// 7. Requery - Check if transaction really go
app.post("/api/vtpass/requery", authMiddleware, async (req,res)=>{
  try{
    const {request_id} = req.body;
    const r = await axios.post(`${VTPASS_BASE}/requery`, {request_id}, {headers: vtpassHeaders()});
    res.json({success:true, data:r.data});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});// ===== Bills =====
app.post("/api/bills/request", authMiddleware, async (req,res)=>{
  try{
    const {target, amount, type, provider, phone} = req.body;
    const amt = parseInt(amount);
    const finalTarget = target || phone || provider || type;
    if(!finalTarget || !amt) return res.json({success:false,message:"Fill details"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    await addHistory(req.uid,{title:`Bill - ${finalTarget}`, amount:-amt, type:"bill", desc:`Bill - ${finalTarget}`});
    await db.ref("clevelup/bills").push({byUid:req.uid, byEmail:req.email, target:finalTarget, provider:provider||"", phone:phone||"", amount:amt, type:type||"BILL", status:"PENDING", createdAt:Date.now()});
    res.json({success:true,message:"Bill request sent - admin will process"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Withdraw =====
app.post("/api/withdraw/request", authMiddleware, async (req,res)=>{
  try{
    const {name,bank,accountNumber,amount, accName, accNum} = req.body;
    const amt = parseInt(amount);
    const fee = 50;
    const finalName = name || accName;
    const finalAcc = accountNumber || accNum;
    if(!finalName||!bank||!finalAcc||!amt) return res.json({success:false,message:"Fill all"});
    if(amt<500) return res.json({success:false,message:"Min withdraw ₦500"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt+fee) return res.json({success:false,message:`Need ₦${(amt+fee).toLocaleString()} including ₦50 fee`});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt-fee);
    await addHistory(req.uid,{title:`Withdraw - ${bank} ${finalAcc}`, amount:-(amt+fee), type:"withdraw", desc:`Withdraw - ${bank} ${finalAcc}`});
    await db.ref("clevelup/withdrawals").push({uid:req.uid, email:req.email, name:finalName, bank, accountNumber:finalAcc, amount:amt, fee, status:"PENDING", createdAt:Date.now()});
    await db.ref("clevelup/withdrawRequests").push({uid:req.uid, name:req.email, amount:amt, accName:finalName, bank, accNum:finalAcc, createdAt:Date.now(), status:"pending"});
    res.json({success:true,message:"Withdraw request sent - admin approves in 24h"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Notify =====
app.post("/api/notify", authMiddleware, async (req,res)=>{
  try{
    const {toUid, title, body, type, chatId} = req.body;
    if(!toUid) return res.json({success:false,message:"No recipient"});
    await notifyUser(toUid, title||"ClevelUp", body||"", {type:type||"general", chatId:chatId||""});
    res.json({success:true});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/notifications", authMiddleware, async (req,res)=>{
  const snap = await db.ref(`clevelup/notifications/${req.uid}`).once("value");
  const data = snap.val()||{};
  const arr = Object.entries(data).map(([id,v])=>({id,...v})).sort((a,b)=>(b.at||0)-(a.at||0));
  res.json({success:true, notifications:arr});
});

// ===== ADMIN =====
app.get("/api/admin/me", authMiddleware, async (req,res)=>{
  const snap = await db.ref(`clevelup/admins/${req.uid}`).once("value");
  const user = await admin.auth().getUser(req.uid).catch(()=>null);
  const isAdmin = snap.exists() || (user?.customClaims?.admin===true);
  res.json({success:true, isAdmin});
});
app.get("/api/admin/stats", authMiddleware, adminMiddleware, async (req,res)=>{
  const [usersSnap, ordersSnap, billsSnap, topupsSnap] = await Promise.all([
    db.ref("clevelup/users").once("value"),
    db.ref("clevelup/orders").once("value"),
    db.ref("clevelup/bills").once("value"),
    db.ref("clevelup/topups").once("value"),
  ]);
  const users = usersSnap.val()||{};
  const orders = ordersSnap.val()||{};
  const bills = billsSnap.val()||{};
  const topups = topupsSnap.val()||{};
  const totalOrdersAmount = Object.values(orders).reduce((s,o)=>s+(o.total||0),0);
  const totalBillsAmount = Object.values(bills).reduce((s,b)=>s+(b.amount||0),0);
  const totalTopups = Object.values(topups).reduce((s,t)=>s+(t.amount||0),0);
  res.json({success:true, stats:{totalUsers:Object.keys(users).length, totalOrders:Object.keys(orders).length, totalOrdersAmount, totalBills:Object.keys(bills).length, totalBillsAmount, totalTopupsCount:Object.keys(topups).length, totalTopups}});
});
app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req,res)=>{
  const [usersSnap, walletsSnap, bannedSnap] = await Promise.all([
    db.ref("clevelup/users").once("value"),
    db.ref("clevelup/wallets").once("value"),
    db.ref("clevelup/banned").once("value"),
  ]);
  const users = usersSnap.val()||{};
  const wallets = walletsSnap.val()||{};
  const banned = bannedSnap.val()||{};
  const list = Object.values(users).map(u=>({uid:u.uid, name:u.name||"", email:u.email||"", phone:u.phone||"", balance:wallets[u.uid]?.balance||0, banned:!!banned[u.uid]}));
  res.json({success:true, users:list});
});
app.post("/api/admin/users/:uid/ban", authMiddleware, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/banned/${req.params.uid}`).set({reason:req.body.reason||"Banned by admin", at:Date.now(), by:req.uid});
  res.json({success:true, message:"User banned"});
});
app.post("/api/admin/users/:uid/unban", authMiddleware, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/banned/${req.params.uid}`).remove();
  res.json({success:true, message:"User unbanned"});
});
app.get("/api/admin/orders", authMiddleware, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/orders").once("value");
  const all = snap.val()||{};
  res.json({success:true, orders:Object.entries(all).map(([id,v])=>({id,...v})).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))});
});
app.post("/api/admin/orders/:id/status", authMiddleware, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/orders/${req.params.id}/status`).set(req.body.status);
  res.json({success:true, message:"Updated"});
});
app.get("/api/admin/withdrawals", authMiddleware, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/withdrawals").once("value");
  const all = snap.val()||{};
  res.json({success:true, withdrawals:Object.entries(all).map(([id,v])=>({id,...v})).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))});
});
app.post("/api/admin/withdrawals/:id/approve", authMiddleware, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/withdrawals/${req.params.id}/status`).set("PAID");
  res.json({success:true, message:"Approved"});
});
app.post("/api/admin/withdrawals/:id/reject", authMiddleware, adminMiddleware, async (req,res)=>{
  const snap = await db.ref(`clevelup/withdrawals/${req.params.id}`).once("value");
  const w = snap.val();
  if(w && w.status==="PENDING"){
    const wallet = await getWallet(w.uid);
    await db.ref(`clevelup/wallets/${w.uid}/balance`).set((wallet.balance||0)+w.amount+w.fee);
    await addHistory(w.uid,{title:"Withdraw Refund", amount:w.amount+w.fee, type:"refund", desc:"Withdraw Refund"});
  }
  await db.ref(`clevelup/withdrawals/${req.params.id}/status`).set("REJECTED");
  res.json({success:true, message:"Rejected + Refunded"});
});
app.get("/api/admin/bills", authMiddleware, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/bills").once("value");
  const all = snap.val()||{};
  res.json({success:true, bills: Object.entries(all).map(([id,v])=>({id, ...v}))});
});
app.get("/api/admin/notifications", authMiddleware, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/notifications").once("value");
  const all = snap.val()||{};
  let list=[];
  Object.entries(all).forEach(([uid, notifs])=>{ Object.entries(notifs||{}).forEach(([id,n])=> list.push({id, toUid:uid, ...n})); });
  res.json({success:true, notifications:list.slice(0,100)});
});

// ===== 404 + Global Error + Shutdown - STANDARD =====
app.use((req,res)=>{
  res.status(404).json({success:false, message:"Route not found: "+req.path});
});
app.use((err, req, res, next)=>{
  console.error("❌ ERROR:", err.message, req.path);
  res.status(500).json({success:false, message:"Server error, try again"});
});
process.on("SIGTERM", ()=>{ console.log("SIGTERM - Shutting down gracefully"); process.exit(0); });
process.on("uncaughtException", (err)=>{ console.error("Uncaught:", err.message); });

const PORT = process.env.PORT || 10000;
app.listen(PORT, ()=> console.log(`✅ ClevelUp Backend on ${PORT}`));
