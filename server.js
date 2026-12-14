// ClevelUp Backend - Render - FIXED for clevelup-d1778
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const axios = require("axios");

const app = express();
app.use(cors());
app.use(express.json());

// ===== Firebase Admin - from Render Env =====
let db = null;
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
  db = admin.database();
  console.log("✅ Firebase Admin initialized");
} else {
  console.log("⚠️ No service account - running without Firebase");
}

function needDb(req,res,next){
  if(!db) return res.status(500).json({success:false,message:"Firebase not configured - check FIREBASE_SERVICE_ACCOUNT on Render"});
  next();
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

// Helpers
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
}
async function notifyUser(toUid, title, body, extra={}){
  await db.ref(`clevelup/notifications/${toUid}`).push({title, body, ...extra, read:false, at: Date.now()});
}

// ===== Root =====
app.get("/", (req,res)=> res.json({success:true, message:"ClevelUp Backend is live ✅"}));

// ===== Wallet =====
app.get("/api/wallet/me", authMiddleware, needDb, async (req,res)=>{
  try{
    const w = await getWallet(req.uid);
    let history = w.history || [];
    if(!Array.isArray(history)) history = Object.values(history);
    res.json({success:true, balance: w.balance||0, history});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

app.post("/api/wallet/send", authMiddleware, needDb, async (req,res)=>{
  try{
    const {to, amount} = req.body;
    const amt = parseInt(amount);
    if(!to || !amt || amt<10) return res.json({success:false,message:"Min ₦10"});
    let toUid = to;
    if(!toUid.includes(":")){
      const usersSnap = await db.ref("clevelup/users").once("value");
      const users = usersSnap.val()||{};
      const found = Object.values(users).find(u=>u.phone===to || u.uid===to);
      if(found) toUid = found.uid;
    }
    if(toUid===req.uid) return res.json({success:false,message:"Cannot send to yourself"});
    const senderW = await getWallet(req.uid);
    if((senderW.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((senderW.balance||0)-amt);
    const recvW = await getWallet(toUid);
    await db.ref(`clevelup/wallets/${toUid}/balance`).set((recvW.balance||0)+amt);
    await addHistory(req.uid,{title:`Sent to ${to}`, amount:-amt, type:"send"});
    await addHistory(toUid,{title:`Received from ${req.email}`, amount:amt, type:"receive"});
    await notifyUser(toUid,"💰 Money Received",`You received ₦${amt.toLocaleString()}`);
    res.json({success:true,message:`Sent ₦${amt.toLocaleString()} successfully`});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Paystack Verify =====
app.post("/api/paystack/verify", authMiddleware, needDb, async (req,res)=>{
  try{
    const {reference} = req.body;
    if(!reference) return res.json({success:false,message:"No reference"});
    const secret = process.env.PAYSTACK_SECRET;
    if(!secret) return res.json({success:false,message:"Paystack secret not set on server"});
    const verify = await axios.get(`https://api.paystack.co/transaction/verify/${reference}`,{headers:{Authorization:`Bearer ${secret}`}});
    const data = verify.data.data;
    if(data.status !== "success") return res.json({success:false,message:"Payment not successful"});
    const amount = data.amount/100;
    const usedSnap = await db.ref(`clevelup/usedRefs/${reference}`).once("value");
    if(usedSnap.exists()) return res.json({success:true,message:"Already credited"});
    await db.ref(`clevelup/usedRefs/${reference}`).set({uid:req.uid, at:Date.now()});
    const w = await getWallet(req.uid);
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)+amount);
    await addHistory(req.uid,{title:"Wallet Topup - Paystack", amount, type:"topup", reference});
    await db.ref("clevelup/topups").push({uid:req.uid, email:req.email, amount, reference, at:Date.now()});
    res.json({success:true,message:`₦${amount.toLocaleString()} added`});
  }catch(e){ console.error(e.response?.data||e.message); res.status(500).json({success:false,message:"Verify failed"}); }
});

// ===== Orders =====
app.get("/api/orders/me", authMiddleware, needDb, async (req,res)=>{
  const snap = await db.ref("clevelup/orders").once("value");
  const all = snap.val()||{};
  const mine = Object.entries(all).map(([id,v])=>({id,...v})).filter(o=>o.byUid===req.uid);
  res.json({success:true, orders:mine});
});
app.post("/api/orders", authMiddleware, needDb, async (req,res)=>{
  try{
    const {items, total} = req.body;
    const tot = parseInt(total);
    if(!tot) return res.json({success:false,message:"Invalid total"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < tot) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-tot);
    await addHistory(req.uid,{title:"Order Payment", amount:-tot, type:"order"});
    const ref = await db.ref("clevelup/orders").push({byUid:req.uid, byEmail:req.email, items, total:tot, status:"PENDING", createdAt:Date.now()});
    res.json({success:true, message:"Order created", id:ref.key});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Bills =====
app.post("/api/bills/request", authMiddleware, needDb, async (req,res)=>{
  try{
    const {target, amount, type} = req.body;
    const amt = parseInt(amount);
    if(!target || !amt) return res.json({success:false,message:"Fill details"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt) return res.json({success:false,message:"Insufficient balance"});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt);
    await addHistory(req.uid,{title:`Bill - ${target}`, amount:-amt, type:"bill"});
    await db.ref("clevelup/bills").push({byUid:req.uid, byEmail:req.email, target, amount:amt, type:type||"BILL", status:"PENDING", createdAt:Date.now()});
    res.json({success:true,message:"Bill request sent - admin will process"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Withdraw =====
app.post("/api/withdraw/request", authMiddleware, needDb, async (req,res)=>{
  try{
    const {name,bank,accountNumber,amount} = req.body;
    const amt = parseInt(amount);
    const fee = 50;
    if(!name||!bank||!accountNumber||!amt) return res.json({success:false,message:"Fill all"});
    if(amt<500) return res.json({success:false,message:"Min withdraw ₦500"});
    const w = await getWallet(req.uid);
    if((w.balance||0) < amt+fee) return res.json({success:false,message:`Need ₦${(amt+fee).toLocaleString()} including ₦50 fee`});
    await db.ref(`clevelup/wallets/${req.uid}/balance`).set((w.balance||0)-amt-fee);
    await addHistory(req.uid,{title:`Withdraw - ${bank} ${accountNumber}`, amount:-(amt+fee), type:"withdraw"});
    await db.ref("clevelup/withdrawals").push({uid:req.uid, email:req.email, name, bank, accountNumber, amount:amt, fee, status:"PENDING", createdAt:Date.now()});
    res.json({success:true,message:"Withdraw request sent - admin approves in 24h"});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});

// ===== Notify =====
app.post("/api/notify", authMiddleware, needDb, async (req,res)=>{
  try{
    const {toUid, title, body, type, chatId} = req.body;
    if(!toUid) return res.json({success:false,message:"No recipient"});
    await notifyUser(toUid, title||"ClevelUp", body||"", {type:type||"general", chatId:chatId||""});
    res.json({success:true});
  }catch(e){ res.status(500).json({success:false,message:e.message}); }
});
app.get("/api/notifications", authMiddleware, needDb, async (req,res)=>{
  const snap = await db.ref(`clevelup/notifications/${req.uid}`).once("value");
  const data = snap.val()||{};
  const arr = Object.entries(data).map(([id,v])=>({id,...v})).sort((a,b)=>(b.at||0)-(a.at||0));
  res.json({success:true, notifications:arr});
});

// ===== ADMIN =====
app.get("/api/admin/me", authMiddleware, needDb, async (req,res)=>{
  const snap = await db.ref(`clevelup/admins/${req.uid}`).once("value");
  const user = await admin.auth().getUser(req.uid).catch(()=>null);
  const isAdmin = snap.exists() || (user?.customClaims?.admin===true);
  res.json({success:true, isAdmin});
});
app.get("/api/admin/stats", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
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
app.get("/api/admin/users", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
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
app.post("/api/admin/users/:uid/ban", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/banned/${req.params.uid}`).set({reason:req.body.reason||"Banned by admin", at:Date.now(), by:req.uid});
  res.json({success:true, message:"User banned"});
});
app.post("/api/admin/users/:uid/unban", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/banned/${req.params.uid}`).remove();
  res.json({success:true, message:"User unbanned"});
});
app.get("/api/admin/orders", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/orders").once("value");
  const all = snap.val()||{};
  res.json({success:true, orders:Object.entries(all).map(([id,v])=>({id,...v})).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))});
});
app.post("/api/admin/orders/:id/status", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/orders/${req.params.id}/status`).set(req.body.status);
  res.json({success:true, message:"Updated"});
});
app.get("/api/admin/withdrawals", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/withdrawals").once("value");
  const all = snap.val()||{};
  res.json({success:true, withdrawals:Object.entries(all).map(([id,v])=>({id,...v})).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))});
});
app.post("/api/admin/withdrawals/:id/approve", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  await db.ref(`clevelup/withdrawals/${req.params.id}/status`).set("PAID");
  res.json({success:true, message:"Approved"});
});
app.post("/api/admin/withdrawals/:id/reject", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  const snap = await db.ref(`clevelup/withdrawals/${req.params.id}`).once("value");
  const w = snap.val();
  if(w && w.status==="PENDING"){
    const wallet = await getWallet(w.uid);
    await db.ref(`clevelup/wallets/${w.uid}/balance`).set((wallet.balance||0)+w.amount+w.fee);
    await addHistory(w.uid,{title:"Withdraw Refund", amount:w.amount+w.fee, type:"refund"});
  }
  await db.ref(`clevelup/withdrawals/${req.params.id}/status`).set("REJECTED");
  res.json({success:true, message:"Rejected + Refunded"});
});
app.get("/api/admin/bills", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/bills").once("value");
  const all = snap.val()||{};
  res.json({success:true, bills:Object.entries(all).map(([id,v])=>({id,...v}))});
});
app.get("/api/admin/notifications", authMiddleware, needDb, adminMiddleware, async (req,res)=>{
  const snap = await db.ref("clevelup/notifications").once("value");
  const all = snap.val()||{};
  let list=[];
  Object.entries(all).forEach(([uid, notifs])=>{ Object.entries(notifs||{}).forEach(([id,n])=> list.push({id, toUid:uid, ...n})); });
  res.json({success:true, notifications:list.slice(0,100)});
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, ()=> console.log(`✅ ClevelUp Backend on ${PORT}`));
