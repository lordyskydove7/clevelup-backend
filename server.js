
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const axios = require("axios");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const app = express();
http://app.use(helmet());
http://app.use(express.json({ limit: "100kb" }));
http://app.use(express.urlencoded({ extended: true, limit: "100kb" }));
const ALLOWED_ORIGINS = [
"https://lordyskydove7.github.io/clevelup-app/", 
"https://clevelup.vercel.app",
"http://localhost:3000",
"http://localhost:5500"
];
http://app.use(cors({
origin: function(origin, cb){
if(!origin) return cb(null, true);
if(ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
return cb(null, false);
},
credentials: true
}));
http://app.use(morgan("combined"));
const generalLimiter = rateLimit({
windowMs: 15 _ 60 _ 1000,
max: 200,
message: {success:false, message:"Too many requests, wait small"}
});
http://app.use(generalLimiter);
const moneyLimiter = rateLimit({
windowMs: 60 * 1000,
max: 10,
message: {success:false, message:"Too many money requests, wait 1 min"}
});
http://app.use("/api/wallet/send", moneyLimiter);
http://app.use("/api/escrow/create", moneyLimiter);
http://app.use("/api/paystack/verify", moneyLimiter);
http://app.use("/api/verify-paystack", moneyLimiter);
let serviceAccount = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
try { serviceAccount = http://JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
catch(e){ http://console.error("FIREBASE_SERVICE_ACCOUNT parse error", http://e.message); }
}
if (serviceAccount) {
http://admin.initializeApp({
credential: http://admin.credential.cert(serviceAccount),
databaseURL: http://process.env.FIREBASE_DATABASE_URL || "https://clevelup-d1778-default-rtdb.firebaseio.com"
});
http://console.log("Firebase Admin initialized");
} else {
http://admin.initializeApp({
databaseURL: http://process.env.FIREBASE_DATABASE_URL || "https://clevelup-d1778-default-rtdb.firebaseio.com"
});
http://console.log("No service account - running with databaseURL only");
}
const db = http://admin.database();
function validate(body, fields){
for(let f of fields){
if(body[f] === undefined || body[f] === null || body[f] === ""){
return f;
}
}
return null;
}
async function getWallet(uid){
const snap = await http://db.ref(`clevelup/wallets/${uid}`).once("value");
let w = http://snap.val();
if(!w){ w = {balance:0, history:[]}; await http://db.ref(`clevelup/wallets/${uid}`).set(w); }
return w;
}
async function addHistory(uid, entry){
const ref = http://db.ref(`clevelup/wallets/${uid}/history`);
const snap = await http://ref.once("value");
let h = http://snap.val() || [];
if(!Array.isArray(h)) h = http://Object.values(h);
http://h.unshift({...entry, at: http://Date.now()});
await http://ref.set(h.slice(0,50));
await http://db.ref(`clevelup/transactions/${uid}`).push({...entry, createdAt: http://Date.now(), status:"Success"});
}
async function notifyUser(toUid, title, body, extra={}){
await http://db.ref(`clevelup/notifications/${toUid}`).push({title, body, ...extra, read:false, at: http://Date.now()});
}
async function authMiddleware(req,res,next){
const header = http://req.headers.authorization || "";
const token = http://header.replace("Bearer ","");
if(!token) return http://res.status(401).json({success:false,message:"No token"});
try{
const decoded = await http://admin.auth().verifyIdToken(token);
http://req.uid = http://decoded.uid;
http://req.email = http://decoded.email || "";
const banSnap = await http://db.ref(`clevelup/banned/${req.uid}`).once("value");
if(banSnap.exists()){
return http://res.status(403).json({success:false,message:"Your account is banned: "+(banSnap.val().reason||"")});
}
next();
}catch(e){ return http://res.status(401).json({success:false,message:"Invalid token"}); }
}
async function adminMiddleware(req,res,next){
const snap = await http://db.ref(`clevelup/admins/${req.uid}`).once("value");
const user = await http://admin.auth().getUser(req.uid).catch(()=>null);
const isAdminClaim = user && http://user.customClaims && http://user.customClaims.admin === true;
if(snap.exists() || isAdminClaim) return next();
return http://res.status(403).json({success:false,message:"Not admin"});
}
http://app.get("/", (req,res)=> http://res.json({success:true, message:"ClevelUp Backend is live"}));
http://app.get("/health", (req,res)=> http://res.json({success:true, status:"ok", uptime: http://process.uptime(), time: new Date().toISOString()}));
http://app.get("/api/wallet/me", authMiddleware, async (req,res)=>{
try{
const w = await getWallet(req.uid);
let history = http://w.history || [];
if(!Array.isArray(history)) history = http://Object.values(history);
http://res.json({success:true, balance: http://w.balance||0, history});
}catch(e){ http://res.status(500).json({success:false,message:e.message}); }
});
http://app.post("/api/wallet/send", authMiddleware, async (req,res)=>{
try{
const missing = validate(req.body, ["to","amount"]);
if(missing) return http://res.json({success:false,message:"Missing: "+missing});
const {to, amount} = http://req.body;
const amt = parseInt(amount);
if(!amt || amt<10) return http://res.json({success:false,message:"Min 10"});
let toUid = to;
const usersSnap = await http://db.ref("clevelup/users").once("value");
const users = http://usersSnap.val()||{};
const found = http://Object.values(users).find(u=>u.phone===to || http://u.uid===to || http://u.email===to);
if(found) toUid = http://found.uid;
if(toUid===req.uid) return http://res.json({success:false,message:"Cannot send to yourself"});
const senderW = await getWallet(req.uid);
if((senderW.balance||0) < amt) return http://res.json({success:false,message:"Insufficient balance"});
await http://db.ref(`clevelup/wallets/${req.uid}/balance`).set((senderW.balance||0)-amt);
const recvW = await getWallet(toUid);
await http://db.ref(`clevelup/wallets/${toUid}/balance`).set((recvW.balance||0)+amt);
await addHistory(req.uid,{title:`Sent to ${to}`, amount:-amt, type:"send", desc:`Sent to ${to}`});
await addHistory(toUid,{title:`Received from ${req.email}`, amount:amt, type:"receive", desc:`Received from ${req.email}`});
await notifyUser(toUid,"Money Received",`You received ${amt.toLocaleString()}`);
http://res.json({success:true,message:`Sent ${amt.toLocaleString()} successfully`});
}catch(e){ http://res.status(500).json({success:false,message:e.message}); }
});
const PORT = http://process.env.PORT || 3000;
http://app.listen(PORT, ()=> http://console.log("running on " + PORT));
  
