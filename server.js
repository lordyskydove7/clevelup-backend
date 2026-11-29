const express = require("express");
const cors = require("cors");
require("dotenv").config();
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

// ===== FIREBASE ADMIN =====
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
  try { serviceAccount = require("./serviceAccountKey.json"); } catch(e){ console.log("No serviceAccountKey.json, using env"); }
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL || "https://clevelup-d1778-default-rtdb.firebaseio.com"
  });
}
const auth = admin.auth();
const db = admin.database();
const ROOT = "clevelup";

// ===== MIDDLEWARE: VERIFY TOKEN + BLOCK BANNED =====
async function verifyToken(req, res, next){
  try{
    const h = req.headers.authorization || "";
    if(!h.startsWith("Bearer ")) return res.status(401).json({success:false, message:"No token"});
    const decoded = await auth.verifyIdToken(h.split(" ")[1]);
    req.user = decoded;

    // ✅ BLOCK BANNED USERS FROM EVERYTHING (bills, withdraw, payment, wallet)
    const banSnap = await db.ref(`${ROOT}/banned/${decoded.uid}`).once("value");
    if(banSnap.exists()){
      return res.status(403).json({success:false, message:"Your account is banned. Reason: " + (banSnap.val().reason || "Contact support")});
    }
    next();
  }catch(e){ return res.status(401).json({success:false, message:"Invalid token"}); }
}

async function verifyAdmin(req, res, next){
  try{
    const h = req.headers.authorization || "";
    if(!h.startsWith("Bearer ")) return res.status(401).json({success:false, message:"No token"});
    const decoded = await auth.verifyIdToken(h.split(" ")[1]);
    if(decoded.admin !== true) return res.status(403).json({success:false, message:"Not admin"});
    req.user = decoded;
    next();
  }catch(e){ return res.status(401).json({success:false, message:"Invalid token"}); }
}

// ===== HEALTH =====
app.get("/", (req,res)=> res.json({success:true, message:"✅ ClevelUp Backend Running"}));
app.get("/health", (req,res)=> res.json({success:true, status:"ok"}));

// ===== MAKE ADMIN - OPEN ONCE, THEN SECURE IT =====
// Open this in browser once: https://clevelup-backend.onrender.com/make-admin
app.get("/make-admin", async (req,res)=>{
  try{
    const email = "lordyskydove@gmail.com";
    const user = await auth.getUserByEmail(email);
    await auth.setCustomUserClaims(user.uid, {admin:true});
    await db.ref(`${ROOT}/users/${user.uid}`).update({isAdmin:true, role:"admin"});
    res.json({success:true, message:"Admin claim set for " + email + ". Now LOGOUT and LOGIN again in app."});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// ===== AUTH / USER =====
app.get("/api/admin/me", verifyToken, async (req,res)=>{
  res.json({success:true, isAdmin: req.user.admin === true, uid: req.user.uid, email: req.user.email});
});

app.get("/api/wallet/me", verifyToken, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/wallets/${req.user.uid}`).once("value");
  res.json({success:true, wallet: snap.val() || {balance:0}});
});

app.get("/api/orders/me", verifyToken, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/orders/${req.user.uid}`).once("value");
  const val = snap.val() || {};
  res.json({success:true, orders: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

app.get("/api/notifications", verifyToken, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/notifications/${req.user.uid}`).once("value");
  const val = snap.val() || {};
  res.json({success:true, notifications: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

// ===== BILLS - Banned users blocked by verifyToken =====
app.post("/api/bills/buy", verifyToken, async (req,res)=>{
  try{
    const {type, network, phone, amount, plan} = req.body;
    if(!type || !phone || !amount) return res.status(400).json({success:false, message:"Missing fields"});
    const wSnap = await db.ref(`${ROOT}/wallets/${req.user.uid}`).once("value");
    const balance = wSnap.val()?.balance || 0;
    if(balance < amount) return res.status(400).json({success:false, message:"Insufficient balance"});
    const newBal = balance - amount;
    await db.ref(`${ROOT}/wallets/${req.user.uid}`).update({balance:newBal, updatedAt: Date.now()});
    const ref = db.ref(`${ROOT}/bills`).push();
    await ref.set({userId:req.user.uid, type, network:network||"", phone, amount, plan:plan||"", status:"success", createdAt:Date.now()});
    await db.ref(`${ROOT}/orders/${req.user.uid}`).push().set({type:"bill", billType:type, phone, amount, status:"success", createdAt:Date.now()});
    res.json({success:true, message:"Bill purchase successful", newBalance:newBal});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// ===== WITHDRAW - Banned blocked =====
app.post("/api/withdraw", verifyToken, async (req,res)=>{
  try{
    const {amount, bank, accountNumber, accountName} = req.body;
    if(!amount || !bank || !accountNumber) return res.status(400).json({success:false, message:"Missing fields"});
    const wSnap = await db.ref(`${ROOT}/wallets/${req.user.uid}`).once("value");
    const balance = wSnap.val()?.balance || 0;
    if(balance < amount) return res.status(400).json({success:false, message:"Insufficient balance"});
    await db.ref(`${ROOT}/wallets/${req.user.uid}`).update({balance: balance - amount, updatedAt:Date.now()});
    const ref = db.ref(`${ROOT}/withdrawals`).push();
    await ref.set({userId:req.user.uid, amount, bank, accountNumber, accountName:accountName||"", status:"pending", createdAt:Date.now()});
    res.json({success:true, message:"Withdrawal request sent, pending approval"});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// ===== WALLET FUND / PAYMENT - Banned blocked =====
app.post("/api/payments/fund", verifyToken, async (req,res)=>{
  try{
    const {amount, reference} = req.body;
    if(!amount) return res.status(400).json({success:false, message:"Amount required"});
    const wSnap = await db.ref(`${ROOT}/wallets/${req.user.uid}`).once("value");
    const balance = wSnap.val()?.balance || 0;
    await db.ref(`${ROOT}/wallets/${req.user.uid}`).update({balance: balance + Number(amount), updatedAt:Date.now()});
    await db.ref(`${ROOT}/payments`).push().set({userId:req.user.uid, amount, reference:reference||"", type:"fund", status:"success", createdAt:Date.now()});
    res.json({success:true, message:"Wallet funded", newBalance: balance + Number(amount)});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

app.post("/api/transfers/send", verifyToken, async (req,res)=>{
  try{
    const {toUid, toEmail, amount} = req.body;
    if(!amount || (!toUid && !toEmail)) return res.status(400).json({success:false, message:"Missing fields"});
    let targetUid = toUid;
    if(!targetUid && toEmail){
      const u = await auth.getUserByEmail(toEmail);
      targetUid = u.uid;
    }
    if(targetUid === req.user.uid) return res.status(400).json({success:false, message:"Cannot transfer to yourself"});
    const wSnap = await db.ref(`${ROOT}/wallets/${req.user.uid}`).once("value");
    const balance = wSnap.val()?.balance || 0;
    if(balance < amount) return res.status(400).json({success:false, message:"Insufficient balance"});
    const tSnap = await db.ref(`${ROOT}/wallets/${targetUid}`).once("value");
    const tBal = tSnap.val()?.balance || 0;
    await db.ref(`${ROOT}/wallets/${req.user.uid}`).update({balance: balance - amount});
    await db.ref(`${ROOT}/wallets/${targetUid}`).update({balance: tBal + Number(amount)});
    await db.ref(`${ROOT}/transfers`).push().set({from:req.user.uid, to:targetUid, amount, status:"success", createdAt:Date.now()});
    res.json({success:true, message:"Transfer successful"});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

// ===== ADMIN: STATS =====
app.get("/api/admin/stats", verifyAdmin, async (req,res)=>{
  try{
    const [users, orders, bills, withdrawals, payments] = await Promise.all([
      db.ref(`${ROOT}/users`).once("value"),
      db.ref(`${ROOT}/orders`).once("value"),
      db.ref(`${ROOT}/bills`).once("value"),
      db.ref(`${ROOT}/withdrawals`).once("value"),
      db.ref(`${ROOT}/payments`).once("value"),
    ]);
    res.json({success:true, stats:{
      totalUsers: users.numChildren(),
      totalOrders: orders.numChildren(),
      totalBills: bills.numChildren(),
      totalWithdrawals: withdrawals.numChildren(),
      totalPayments: payments.numChildren()
    }});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

app.get("/api/admin/users", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/users`).once("value");
  const val = snap.val() || {};
  res.json({success:true, users: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

app.get("/api/admin/bills", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/bills`).once("value");
  const val = snap.val() || {};
  res.json({success:true, bills: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

app.get("/api/admin/withdrawals", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/withdrawals`).once("value");
  const val = snap.val() || {};
  res.json({success:true, withdrawals: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

app.get("/api/admin/payments", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/payments`).once("value");
  const val = snap.val() || {};
  res.json({success:true, payments: Object.keys(val).map(k=>({id:k, ...val[k]}))});
});

// ===== ADMIN: BAN / UNBAN =====
app.post("/api/admin/ban", verifyAdmin, async (req,res)=>{
  try{
    const {uid, reason} = req.body;
    if(!uid) return res.status(400).json({success:false, message:"uid required"});
    await db.ref(`${ROOT}/banned/${uid}`).set({banned:true, reason:reason||"Violated terms", at:Date.now(), by:req.user.uid});
    await auth.updateUser(uid, {disabled:true});
    res.json({success:true, message:"User banned"});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

app.post("/api/admin/unban", verifyAdmin, async (req,res)=>{
  try{
    const {uid} = req.body;
    if(!uid) return res.status(400).json({success:false, message:"uid required"});
    await db.ref(`${ROOT}/banned/${uid}`).remove();
    await auth.updateUser(uid, {disabled:false});
    res.json({success:true, message:"User unbanned"});
  }catch(e){ res.status(500).json({success:false, message:e.message}); }
});

app.get("/api/admin/banned", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/banned`).once("value");
  const val = snap.val() || {};
  res.json({success:true, banned: Object.keys(val).map(k=>({uid:k, ...val[k]}))});
});

// ===== ADMIN: APPROVE WITHDRAWAL =====
app.post("/api/admin/withdrawals/:id/approve", verifyAdmin, async (req,res)=>{
  await db.ref(`${ROOT}/withdrawals/${req.params.id}`).update({status:"approved", approvedAt:Date.now()});
  res.json({success:true, message:"Withdrawal approved"});
});
app.post("/api/admin/withdrawals/:id/reject", verifyAdmin, async (req,res)=>{
  const snap = await db.ref(`${ROOT}/withdrawals/${req.params.id}`).once("value");
  const w = snap.val();
  if(w && w.userId && w.amount){
    const ws = await db.ref(`${ROOT}/wallets/${w.userId}`).once("value");
    const bal = ws.val()?.balance || 0;
    await db.ref(`${ROOT}/wallets/${w.userId}`).update({balance: bal + Number(w.amount)});
  }
  await db.ref(`${ROOT}/withdrawals/${req.params.id}`).update({status:"rejected"});
  res.json({success:true, message:"Withdrawal rejected, money refunded"});
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, ()=> console.log(`✅ ClevelUp Backend on ${PORT}`));
