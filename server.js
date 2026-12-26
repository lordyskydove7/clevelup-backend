// ===== CLEVELUP BACKEND - FULL FIXED FINAL - Render =====
require("dotenv").config();
const express=require("express"),cors=require("cors"),admin=require("firebase-admin"),axios=require("axios"),helmet=require("helmet"),rateLimit=require("express-rate-limit"),morgan=require("morgan"),crypto=require("crypto");
const app=express();
app.set("trust proxy",1);

const PAYSTACK_SECRET=process.env.PAYSTACK_SECRET_KEY||"";
const PAYSTACK_PUBLIC=process.env.PAYSTACK_PUBLIC_KEY||"";
const VTPASS_API_KEY=process.env.VTPASS_API_KEY||"";
const VTPASS_SECRET_KEY=process.env.VTPASS_SECRET_KEY||"";
const VTPASS_BASE=process.env.VTPASS_BASE||"https://api.vtpass.com/api";
const OPAY_ACCOUNT_NAME=process.env.OPAY_ACCOUNT_NAME||"ClevelUp";
const OPAY_ACCOUNT_NUMBER=process.env.OPAY_ACCOUNT_NUMBER||"";
const TURN_KEY_ID=process.env.TURN_KEY_ID||"";
const TURN_KEY_API_TOKEN=process.env.TURN_KEY_API_TOKEN||"";
const OWNER_UID="554vvF1u5DZh60ILVJFmk66P5k03";
const DELIVERY_FEES={Lagos:1500,Abuja:2500,Rivers:2000,Kano:3000,Other:3500};
const PROMO_CODES={WELCOME10:{percent:10,max:1000},CLEVEL20:{percent:20,max:2000}};
const money2=n=>Math.round(Number(n||0)*100)/100;
const fmtNGN=n=>'₦'+money2(n).toLocaleString('en-NG',{minimumFractionDigits:2,maximumFractionDigits:2});
const hashKey=s=>crypto.createHash('sha256').update(String(s)).digest('hex');

let serviceAccount=null;
if(process.env.FIREBASE_SERVICE_ACCOUNT){
  try{serviceAccount=JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);}
  catch(e){console.error("FIREBASE_SERVICE_ACCOUNT parse error");}
}
if(serviceAccount){
  try{
    admin.initializeApp({
      credential:admin.credential.cert(serviceAccount),
      databaseURL:process.env.FIREBASE_DATABASE_URL||"https://clevelup-d1778-default-rtdb.firebaseio.com"
    });
    console.log("Firebase Admin initialized");
  }catch(e){console.error("Firebase init error",e.message);serviceAccount=null;}
}
const db=serviceAccount?admin.database():null;

async function getWallet(uid){
  const snap=await db.ref(`users/${uid}/wallet`).once("value");
  let bal=snap.val();
  if(bal===null||bal===undefined||typeof bal==='object'){bal=0;await db.ref(`users/${uid}/wallet`).set(0);}
  return{balance:money2(bal)};
}
async function changeWallet(uid,delta){
  delta=money2(delta);
  const result=await db.ref(`users/${uid}/wallet`).transaction(current=>{
    const next=money2((Number(current)||0)+delta);
    if(next<0)return;
    return next;
  });
  return result.committed;
}
async function addHistory(uid,entry){
  const signedAmount=money2(entry.amount||0);
  const amount=money2(Math.abs(signedAmount));
  const type=signedAmount>=0?'credit':'debit';
  const category=entry.category||(
    entry.type==='topup'?'fund':
    entry.type==='send'||entry.type==='receive'?'send':
    entry.type==='withdraw'?'withdraw':
    entry.type==='bill'?'bill':
    entry.type==='escrow'||entry.type==='sale'?'market':'general'
  );
  const record={type,category,desc:entry.desc||entry.title||'Transaction',method:entry.method||entry.title||'Wallet',amount,status:entry.status||'completed',createdAt:Date.now()};
  await db.ref(`wallet_transactions/${uid}`).push(record);
  await db.ref(`transactions/${uid}`).push({...entry,amount:signedAmount,createdAt:record.createdAt,status:"Success"});
}
async function sendFCM(toUid,title,body,extra={}){
  try{
    if(!serviceAccount||!db)return;
    let snap=await db.ref(`fcmTokens/${toUid}`).once("value");
    let token=snap.val();
    if(!token){
      snap=await db.ref(`users/${toUid}/fcmToken`).once("value");
      token=snap.val();
    }
    if(!token)return;
    const cleanData={};
    for(let k in extra)cleanData[k]=String(extra[k]);
    await admin.messaging().send({
      token,
      notification:{title,body},
      data:{title,body,...cleanData},
      webpush:{notification:{title,body,icon:'https://lordyskydove7.github.io/clevelup-app/icon-192.png'}},
      android:{notification:{sound:'default',channelId:'clevelup'}},
      apns:{payload:{aps:{sound:'default'}}}
    });
  }catch(e){
    if(e.code==='messaging/registration-token-not-registered'||e.code==='messaging/invalid-registration-token'){
      await db.ref(`fcmTokens/${toUid}`).remove().catch(()=>{});
      await db.ref(`users/${toUid}/fcmToken`).remove().catch(()=>{});
    }
    console.log("FCM fail:",e.message);
  }
}
async function notifyUser(toUid,title,body,extra={}){
  if(!db)return;
  const notif={title,body,text:body,from:'system',...extra,read:false,at:Date.now(),time:Date.now()};
  await db.ref(`notifications/${toUid}`).push(notif);
  await db.ref(`notifs/${toUid}`).push(notif).catch(()=>{});
  await sendFCM(toUid,title,body,extra);
}
async function transitionStatus(path,fromStatus,toStatus,extra={}){
  const result=await db.ref(path).transaction(current=>{
    if(!current||current.status!==fromStatus)return;
    return{...current,...extra,status:toStatus,updatedAt:Date.now()};
  });
  return result.committed?result.snapshot.val():null;
}
async function creditWithClaim(claimPath,claimData,uid,amount){
  const claim=await db.ref(claimPath).transaction(current=>{
    if(current)return;
    return{...claimData,status:'processing',at:Date.now()};
  });
  if(!claim.committed)return false;
  const ok=await changeWallet(uid,amount);
  if(!ok){
    await db.ref(claimPath).remove().catch(()=>{});
    throw new Error("Wallet credit failed");
  }
  await db.ref(claimPath).update({status:'credited',creditedAt:Date.now()});
  return true;
}
function paystackOwnerUid(data){
  if(data.metadata?.uid)return data.metadata.uid;
  if(data.metadata?.custom_fields){
    const f=data.metadata.custom_fields.find(x=>x.variable_name==='uid');
    if(f)return f.value;
  }
  return null;
}
async function isAdminUid(uid){
  if(uid===OWNER_UID)return true;
  const snap=await db.ref(`users/${uid}/isAdmin`).once("value");
  return snap.val()===true;
}

app.post("/api/paystack/webhook",express.raw({type:'application/json'}),async(req,res)=>{
  try{
    if(!PAYSTACK_SECRET||!db)return res.sendStatus(200);
    const hash=crypto.createHmac('sha512',PAYSTACK_SECRET).update(req.body).digest('hex');
    const signature=req.headers['x-paystack-signature']||'';
    if(hash.length!==signature.length||!crypto.timingSafeEqual(Buffer.from(hash),Buffer.from(signature)))return res.sendStatus(401);
    const event=JSON.parse(req.body.toString());
    if(event.event==='charge.success'){
      const data=event.data;
      if(data.currency&&data.currency!=='NGN')return res.sendStatus(200);
      const reference=data.reference;
      const amount=money2(data.amount/100);
      const uid=paystackOwnerUid(data);
      if(!uid||!reference||amount<=0)return res.sendStatus(200);
      const credited=await creditWithClaim(`paystackClaims/${hashKey(reference)}`,{uid,amount,reference,via:'webhook'},uid,amount);
      if(credited){
        await addHistory(uid,{title:"Wallet Top-up (Paystack)",amount,type:"topup",method:"Paystack",desc:`Paystack ${reference} via webhook`});
        await notifyUser(uid,"💰 Wallet Top-up",`${fmtNGN(amount)} added to your wallet`);
      }
    }
    res.sendStatus(200);
  }catch(e){console.error('Webhook error',e.message);res.sendStatus(500);}
});

app.use(helmet());
app.use(express.json({limit:"2mb"}));
app.use(express.urlencoded({extended:true,limit:"2mb"}));
const ALLOWED_ORIGINS=["https://lordyskydove7.github.io","http://localhost:3000","http://localhost:5500","http://localhost:8080"];
app.use(cors({
  origin:(origin,cb)=>{
    if(!origin)return cb(null,true);
    if(ALLOWED_ORIGINS.includes(origin))return cb(null,true);
    return cb(null,false);
  },
  credentials:true
}));
app.use(morgan("combined"));
app.use(rateLimit({windowMs:15*60*1000,max:300,message:{success:false,message:"Too many requests, wait small"}}));
const moneyLimiter=rateLimit({windowMs:60*1000,max:15,message:{success:false,message:"Too many money requests, wait 1 min"}});
[
  "/api/wallet/send","/api/escrow/create","/api/escrow/release","/api/paystack/verify",
  "/api/verify-payment","/api/send-push","/api/vtpass","/api/withdraw/request",
  "/api/earn/gigs","/api/earn/tasks","/api/referral/claim"
].forEach(p=>app.use(p,moneyLimiter));

function validate(body,fields){
  for(let f of fields)if(body[f]===undefined||body[f]===null||body[f]==="")return f;
  return null;
}
async function findUserByEmailOrPhoneOrUid(to){
  if(!to)return null;
  to=String(to).trim();
  const byUid=await db.ref(`users/${to}`).once("value");
  if(byUid.exists())return{uid:to,...byUid.val()};
  const lower=to.toLowerCase().replace(/^@/,'');
  for(const field of ["email","username"]){
    const snap=await db.ref("users").orderByChild(field).equalTo(lower).limitToFirst(1).once("value");
    if(snap.exists()){
      let found=null;
      snap.forEach(c=>{found={uid:c.key,...c.val()};});
      if(found)return found;
    }
  }
  const byPhone=await db.ref("users").orderByChild("phone").equalTo(to).limitToFirst(1).once("value");
  if(byPhone.exists()){
    let found=null;
    byPhone.forEach(c=>{found={uid:c.key,...c.val()};});
    if(found)return found;
  }
  const pub=await db.ref("publicProfiles").orderByChild("username").equalTo(lower).limitToFirst(1).once("value");
  if(pub.exists()){
    let uid=null;
    pub.forEach(c=>{uid=c.key;});
    if(uid){
      const user=await db.ref(`users/${uid}`).once("value");
      if(user.exists())return{uid,...user.val()};
    }
  }
  return null;
}
async function authMiddleware(req,res,next){
  if(!db)return res.status(500).json({success:false,message:"Firebase not configured"});
  const token=(req.headers.authorization||"").replace("Bearer ","");
  if(!token)return res.status(401).json({success:false,message:"No token"});
  try{
    const decoded=await admin.auth().verifyIdToken(token);
    req.uid=decoded.uid;req.email=decoded.email||"";
    const userBanSnap=await db.ref(`users/${req.uid}/banned`).once("value");
    if(userBanSnap.val()===true)return res.status(403).json({success:false,message:"Your account is banned"});
    next();
  }catch(e){return res.status(401).json({success:false,message:"Invalid token"});}
}
async function adminMiddleware(req,res,next){
  try{
    if(await isAdminUid(req.uid))return next();
    const user=await admin.auth().getUser(req.uid).catch(()=>null);
    if(user?.customClaims?.admin===true)return next();
    return res.status(403).json({success:false,message:"Not admin"});
  }catch(e){return res.status(403).json({success:false,message:"Not admin"});}
}
async function adminAudit(req,action,data={}){
  await db.ref("adminAudit").push({by:req.uid,action,...data,at:Date.now()}).catch(()=>{});
}

app.get("/",(req,res)=>res.json({success:true,message:"ClevelUp Backend is live ✅",firebase:!!db}));
app.get("/health",(req,res)=>res.json({success:true,status:"ok",firebase:!!db,uptime:process.uptime(),time:new Date().toISOString()}));
app.get("/api/health",(req,res)=>res.json({success:true,status:"ok",firebase:!!db,hasPaystack:!!PAYSTACK_PUBLIC,hasPaystackSecret:!!PAYSTACK_SECRET,hasVtpass:!!VTPASS_API_KEY,hasFcm:!!serviceAccount,hasTurn:!!(TURN_KEY_ID&&TURN_KEY_API_TOKEN)}));
app.get("/api/config",(req,res)=>res.json({paystackPublicKey:PAYSTACK_PUBLIC,opayName:OPAY_ACCOUNT_NAME,opayNumber:OPAY_ACCOUNT_NUMBER,vapidKey:process.env.FCM_VAPID_KEY||''}));

app.get("/api/turn-credentials",authMiddleware,async(req,res)=>{
  try{
    if(!TURN_KEY_ID||!TURN_KEY_API_TOKEN){
      return res.json({success:true,turn:false,iceServers:[
        {urls:"stun:stun.cloudflare.com:3478"},
        {urls:"stun:stun.l.google.com:19302"}
      ]});
    }
    const r=await axios.post(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {ttl:3600,customIdentifier:String(req.uid).slice(0,32)},
      {headers:{Authorization:`Bearer ${TURN_KEY_API_TOKEN}`,"Content-Type":"application/json"},timeout:10000}
    );
    let iceServers=r.data.iceServers||r.data.result?.iceServers||[];
    if(!Array.isArray(iceServers))iceServers=[iceServers];
    if(!iceServers.length)throw new Error("Cloudflare no return ICE servers");
    res.json({success:true,turn:true,iceServers,expiresIn:3600});
  }catch(e){
    console.error("TURN credentials failed",e.response?.data||e.message);
    res.json({success:true,turn:false,iceServers:[
      {urls:"stun:stun.cloudflare.com:3478"},
      {urls:"stun:stun.l.google.com:19302"}
    ]});
  }
});
app.post("/api/call/ring",authMiddleware,async(req,res)=>{
  try{
    const callId=String(req.body.callId||'');
    if(!callId)return res.json({success:false,message:"callId missing"});
    const call=(await db.ref(`calls/${callId}`).once("value")).val();
    if(!call||call.callerId!==req.uid||call.status!=='ringing'){
      return res.status(403).json({success:false,message:"Invalid call"});
    }
    await notifyUser(
      call.receiverId,
      "📞 Incoming "+(call.type==='video'?'Video':'Voice')+" Call",
      `${call.callerName||'Friend'} dey call you`,
      {type:"incoming_call",callId,callerId:req.uid,callType:call.type||'voice'}
    );
    res.json({success:true,message:"Call push sent"});
  }catch(e){res.status(500).json({success:false,message:"Call push failed"});}
});

app.post("/api/fcm/save-token",authMiddleware,async(req,res)=>{
  try{
    const{token}=req.body;
    if(!token||String(token).length>500)return res.json({success:false,message:"Invalid token"});
    await db.ref(`fcmTokens/${req.uid}`).set(token);
    await db.ref(`users/${req.uid}/fcmToken`).set(token);
    await db.ref(`users/${req.uid}/fcmEnabled`).set(true);
    res.json({success:true,message:"Token saved"});
  }catch(e){res.status(500).json({success:false,message:"Token save failed"});}
});
app.post("/api/send-push",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const{toUid,title,body,data}=req.body;
    if(!toUid||!title||!body)return res.json({success:false,message:"toUid + title + body needed"});
    await notifyUser(toUid,String(title).slice(0,100),String(body).slice(0,500),data||{});
    res.json({success:true,message:"Push sent"});
  }catch(e){res.status(500).json({success:false,message:"Push failed"});}
});
app.post("/api/fcm/broadcast",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const{title,body}=req.body;
    if(!title||!body)return res.json({success:false,message:"title + body needed"});
    const users=(await db.ref("users").once("value")).val()||{};
    const uids=Object.keys(users);
    for(let i=0;i<uids.length;i+=20){
      await Promise.all(uids.slice(i,i+20).map(uid=>notifyUser(uid,String(title).slice(0,100),String(body).slice(0,500),{type:"broadcast"})));
    }
    res.json({success:true,message:`Push broadcast sent to ${uids.length} users`});
  }catch(e){res.status(500).json({success:false,message:"Broadcast failed"});}
});

app.post("/api/verify-bank",authMiddleware,async(req,res)=>{
  try{
    const{account,bank}=req.body;
    if(!account||String(account).length!==10)return res.json({success:false,message:"Enter 10-digit account"});
    if(!PAYSTACK_SECRET)return res.json({success:false,message:"Paystack secret not set"});
    const bankCodes={'OPay':'999992','PalmPay':'999991','Moniepoint MFB':'50515','Kuda Bank':'50211','Access Bank':'044','GTBank':'058','First Bank':'011','UBA':'033','Zenith Bank':'057','Fidelity Bank':'070','FCMB':'214','Stanbic IBTC':'221','Sterling Bank':'232','Union Bank':'032','Wema Bank':'035','Polaris Bank':'076','Ecobank':'050','Keystone Bank':'082'};
    const code=/^\d+$/.test(String(bank).trim())?String(bank).trim():(bankCodes[bank]||'');
    if(!code)return res.json({success:false,message:"Unknown bank"});
    const r=await axios.get(`https://api.paystack.co/bank/resolve?account_number=${account}&bank_code=${code}`,{headers:{Authorization:`Bearer ${PAYSTACK_SECRET}`}});
    if(r.data.status)return res.json({success:true,account_name:r.data.data.account_name,account_number:r.data.data.account_number});
    return res.json({success:false,message:r.data.message});
  }catch(e){res.status(500).json({success:false,message:e.response?.data?.message||"Bank verify failed"});}
});

app.get("/api/wallet/me",authMiddleware,async(req,res)=>{
  try{
    const w=await getWallet(req.uid);
    const hist=(await db.ref(`wallet_transactions/${req.uid}`).once("value")).val()||{};
    const history=Object.keys(hist).map(k=>({id:k,...hist[k]})).reverse().slice(0,50);
    res.json({success:true,balance:w.balance,history});
  }catch(e){res.status(500).json({success:false,message:"Wallet load failed"});}
});
app.post("/api/wallet/send",authMiddleware,async(req,res)=>{
  try{
    const to=req.body.to||req.body.toEmail;
    const amt=money2(req.body.amount);
    if(!to||!amt)return res.json({success:false,message:"Missing: to / amount"});
    if(amt<10)return res.json({success:false,message:"Min ₦10.00"});
    if(amt>1000000)return res.json({success:false,message:"Max ₦1,000,000 per send"});
    const found=await findUserByEmailOrPhoneOrUid(to);
    if(!found)return res.json({success:false,message:"User not found"});
    if(found.uid===req.uid)return res.json({success:false,message:"Cannot send to yourself"});
    const idem=req.body.idempotencyKey?hashKey(req.uid+"_"+req.body.idempotencyKey):null;
    if(idem){
      const claim=await db.ref(`walletSendClaims/${idem}`).transaction(current=>{
        if(current)return;
        return{from:req.uid,to:found.uid,amount:amt,status:'processing',at:Date.now()};
      });
      if(!claim.committed){
        const w=await getWallet(req.uid);
        return res.json({success:true,message:"Already processed",balance:w.balance});
      }
    }
    if(!await changeWallet(req.uid,-amt)){
      if(idem)await db.ref(`walletSendClaims/${idem}`).remove().catch(()=>{});
      return res.json({success:false,message:"Insufficient balance"});
    }
    if(!await changeWallet(found.uid,amt)){
      await changeWallet(req.uid,amt);
      if(idem)await db.ref(`walletSendClaims/${idem}`).remove().catch(()=>{});
      return res.json({success:false,message:"Send failed, refunded"});
    }
    if(idem)await db.ref(`walletSendClaims/${idem}`).update({status:'completed',completedAt:Date.now()});
    await addHistory(req.uid,{title:`Sent to ${to}`,amount:-amt,type:"send",method:"Wallet Transfer",desc:`Sent to ${to}`});
    await addHistory(found.uid,{title:`Received from ${req.email}`,amount:amt,type:"receive",method:"Wallet Transfer",desc:`Received from ${req.email}`});
    await notifyUser(found.uid,"💰 Money Received",`You received ${fmtNGN(amt)}`);
    const w=await getWallet(req.uid);
    res.json({success:true,message:`Sent ${fmtNGN(amt)} successfully`,balance:w.balance});
  }catch(e){res.status(500).json({success:false,message:"Send failed"});}
});

async function handlePaystackVerify(req,res){
  try{
    const{reference}=req.body;
    if(!reference)return res.json({success:false,message:"Reference missing"});
    if(!PAYSTACK_SECRET)return res.status(500).json({success:false,message:"Paystack secret not set"});
    const r=await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,{headers:{Authorization:`Bearer ${PAYSTACK_SECRET}`}});
    const data=r.data.data;
    if(data.status!=="success")return res.json({success:false,message:"Payment not successful"});
    if(data.currency&&data.currency!=='NGN')return res.json({success:false,message:"Invalid currency"});
    const ownerUid=paystackOwnerUid(data);
    const payerEmail=String(data.customer?.email||'').toLowerCase();
    if(ownerUid&&ownerUid!==req.uid)return res.status(403).json({success:false,message:"Payment no be your own"});
    if(!ownerUid&&payerEmail&&req.email&&payerEmail!==req.email.toLowerCase())return res.status(403).json({success:false,message:"Payment email mismatch"});
    const amount=money2(data.amount/100);
    if(amount<=0)return res.json({success:false,message:"Invalid amount"});
    const credited=await creditWithClaim(`paystackClaims/${hashKey(reference)}`,{uid:req.uid,amount,reference,via:'verify'},req.uid,amount);
    if(!credited){
      const w=await getWallet(req.uid);
      return res.json({success:true,message:"Already credited",amount,balance:w.balance});
    }
    await addHistory(req.uid,{title:"Wallet Top-up (Paystack)",amount,type:"topup",method:"Paystack",desc:`Paystack ${reference}`});
    await notifyUser(req.uid,"💰 Wallet Top-up",`${fmtNGN(amount)} added to your wallet`);
    const w=await getWallet(req.uid);
    res.json({success:true,message:`${fmtNGN(amount)} added`,amount,balance:w.balance});
  }catch(e){res.status(500).json({success:false,message:e.response?.data?.message||"Payment verify failed"});}
}
app.post("/api/paystack/verify",authMiddleware,handlePaystackVerify);
app.post("/api/verify-payment",authMiddleware,handlePaystackVerify);

app.get("/api/opay/info",authMiddleware,async(req,res)=>{
  res.json({success:true,accountName:OPAY_ACCOUNT_NAME,accountNumber:OPAY_ACCOUNT_NUMBER,note:"Send money, then submit reference below"});
});
app.post("/api/opay/submit",authMiddleware,async(req,res)=>{
  try{
    const missing=validate(req.body,["amount","ref"]);
    if(missing)return res.json({success:false,message:"Missing: "+missing});
    const amount=money2(req.body.amount);
    if(amount<=0||amount>1000000)return res.json({success:false,message:"Invalid amount"});
    const ref=String(req.body.ref).trim().slice(0,100);
    const id=hashKey(req.uid+"_"+ref);
    const claim=await db.ref(`opayManual/${id}`).transaction(current=>{
      if(current)return;
      return{uid:req.uid,email:req.email,amount,ref,status:"pending",at:Date.now()};
    });
    if(!claim.committed)return res.json({success:false,message:"Reference already submitted"});
    await notifyUser(req.uid,"⏳ OPay Top-up Pending","Admin go confirm your OPay payment soon");
    res.json({success:true,message:"Submitted. Admin go confirm soon."});
  }catch(e){res.status(500).json({success:false,message:"OPay submit failed"});}
});

const vtHeaders=()=>({'api-key':VTPASS_API_KEY,'secret-key':VTPASS_SECRET_KEY,'Content-Type':'application/json'});
function normalizeVtpassService(serviceID,type,plan){
  let service=String(serviceID||'').trim().toLowerCase();
  const billType=String(type||'').toLowerCase();
  const planText=String(plan||'').toLowerCase();
  const isData=billType.includes('data')||/\b(mb|gb)\b/.test(planText);
  const dataMap={mtn:'mtn-data',glo:'glo-data',airtel:'airtel-data','9mobile':'etisalat-data',etisalat:'etisalat-data'};
  if(isData&&dataMap[service])service=dataMap[service];
  if(service==='9mobile')service='etisalat';
  return service;
}
app.get("/api/vtpass/variations",authMiddleware,async(req,res)=>{
  try{
    const serviceID=normalizeVtpassService(req.query.serviceID,req.query.type,req.query.plan);
    if(!serviceID)return res.json({success:false,message:"serviceID missing"});
    const r=await axios.get(`${VTPASS_BASE}/service-variations?serviceID=${encodeURIComponent(serviceID)}`,{headers:vtHeaders()});
    res.json({success:true,serviceID,data:r.data});
  }catch(e){res.status(500).json({success:false,message:e.response?.data?.response_description||"Variations failed"});}
});
app.post("/api/vtpass/verify",authMiddleware,async(req,res)=>{
  try{
    const{billersCode,type,plan,meterType}=req.body;
    const serviceID=normalizeVtpassService(req.body.serviceID,type,plan);
    if(!billersCode||!serviceID)return res.json({success:false,message:"billersCode + serviceID needed"});
    const payload={billersCode,serviceID};
    if(serviceID.includes('electric'))payload.type=String(meterType||type||'prepaid').toLowerCase().includes('post')?'postpaid':'prepaid';
    const r=await axios.post(`${VTPASS_BASE}/merchant-verify`,payload,{headers:vtHeaders()});
    res.json({success:true,content:r.data.content||{},data:r.data});
  }catch(e){res.status(500).json({success:false,message:e.response?.data?.response_description||"Verify failed"});}
});
async function resolveVtpassVariation(serviceID,variation_code,clientAmount,plan){
  const needsVariation=serviceID.includes('data')||['dstv','gotv','startimes'].includes(serviceID);
  if(!needsVariation&&!variation_code)return{amount:money2(clientAmount),variation_code:''};
  const r=await axios.get(`${VTPASS_BASE}/service-variations?serviceID=${encodeURIComponent(serviceID)}`,{headers:vtHeaders()});
  const variations=r.data.content?.variations||r.data.content?.varations||[];
  let found=null;
  if(variation_code)found=variations.find(v=>String(v.variation_code)===String(variation_code));
  if(!found&&plan){
    const wanted=String(plan).toLowerCase().replace(/₦[\d,]+(?:\.\d+)?/g,'').replace(/[^a-z0-9]+/g,' ').trim();
    const amountWanted=money2(clientAmount);
    found=variations.find(v=>{
      const name=String(v.name||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
      return money2(v.variation_amount)===amountWanted&&(name.includes(wanted)||wanted.includes(name));
    })||variations.find(v=>money2(v.variation_amount)===amountWanted);
  }
  if(!found)throw new Error("Plan no dey available, choose another plan");
  const expected=money2(found.variation_amount);
  if(expected<=0)throw new Error("Variation price unavailable");
  return{amount:expected,variation_code:String(found.variation_code)};
}
async function handleVtpassPay(req,res){
  let debited=false,amt=0,claimPath=null;
  try{
    const missing=validate(req.body,["serviceID","billersCode","amount"]);
    if(missing)return res.json({success:false,message:"Missing: "+missing});
    const{billersCode,phone,type,plan,meterType}=req.body;
    const serviceID=normalizeVtpassService(req.body.serviceID,type,plan);
    const resolved=await resolveVtpassVariation(serviceID,req.body.variation_code,req.body.amount,plan);
    amt=resolved.amount;
    const variation_code=resolved.variation_code;
    if(amt<=0||amt>500000)return res.json({success:false,message:"Invalid amount"});
    const request_id=String(req.body.request_id||("CLEVELUP_"+Date.now()+"_"+crypto.randomBytes(4).toString('hex'))).slice(0,100);
    claimPath=`vtpassClaims/${hashKey(req.uid+"_"+request_id)}`;
    const claim=await db.ref(claimPath).transaction(current=>{
      if(current&&current.status!=='failed')return;
      return{uid:req.uid,serviceID,billersCode,amount:amt,request_id,status:'processing',at:Date.now()};
    });
    if(!claim.committed){
      const existing=(await db.ref(claimPath).once("value")).val();
      const w=await getWallet(req.uid);
      if(existing?.status==='completed')return res.json({success:true,message:"Already processed",balance:w.balance,commission:0});
      return res.json({success:false,message:"Bill request still processing",balance:w.balance});
    }
    debited=await changeWallet(req.uid,-amt);
    if(!debited){
      await db.ref(claimPath).update({status:'failed',code:'INSUFFICIENT'}).catch(()=>{});
      return res.json({success:false,message:"Insufficient wallet balance"});
    }
    const payload={request_id,serviceID,billersCode,amount:amt,phone:phone||billersCode};
    if(variation_code)payload.variation_code=variation_code;
    if(serviceID.includes('electric'))payload.type=String(meterType||type||'prepaid').toLowerCase().includes('post')?'postpaid':'prepaid';
    const r=await axios.post(`${VTPASS_BASE}/pay`,payload,{headers:vtHeaders()});
    if(r.data.code&&r.data.code!=="000"){
      await changeWallet(req.uid,amt);debited=false;
      await db.ref(claimPath).update({status:'failed',code:r.data.code});
      await db.ref(`bills`).push({uid:req.uid,type:type||'',provider:serviceID,plan:plan||variation_code||'',number:billersCode,amount:amt,request_id,status:'failed',paid:false,code:r.data.code,time:Date.now()});
      const w=await getWallet(req.uid);
      return res.json({success:false,code:r.data.code,message:r.data.response_description||"VTpass failed - refunded",balance:w.balance});
    }
    debited=false;
    await db.ref(claimPath).update({status:'completed',completedAt:Date.now()});
    await addHistory(req.uid,{title:`Bill Payment - ${serviceID}`,amount:-amt,type:"bill",method:"Bills",desc:`${type||'Bill'} - ${serviceID} to ${billersCode}`});
    await db.ref(`billRequests`).push({uid:req.uid,email:req.email,serviceID,billersCode,variation_code:variation_code||'',amount:amt,request_id,status:"Success",at:Date.now()});
    await db.ref(`bills`).push({uid:req.uid,type:type||'',provider:serviceID,plan:plan||variation_code||'',number:billersCode,amount:amt,request_id,status:'paid',paid:true,code:r.data.code||'000',time:Date.now()});
    await notifyUser(req.uid,"🧾 Bill Paid",`${serviceID} ${fmtNGN(amt)} successful`);
    const w=await getWallet(req.uid);
    res.json({success:true,code:'000',message:"Bill paid successfully",data:r.data.content||{},balance:w.balance,commission:0});
  }catch(e){
    if(debited&&amt>0)await changeWallet(req.uid,amt).catch(()=>{});
    if(claimPath)await db.ref(claimPath).update({status:'failed'}).catch(()=>{});
    res.status(500).json({success:false,message:e.response?.data?.response_description||e.message||"Bill payment failed"});
  }
}
app.post("/api/vtpass",authMiddleware,handleVtpassPay);
app.post("/api/vtpass/pay",authMiddleware,handleVtpassPay);
app.post("/api/vtpass/query",authMiddleware,async(req,res)=>{
  try{
    const r=await axios.post(`${VTPASS_BASE}/requery`,{request_id:req.body.request_id},{headers:vtHeaders()});
    res.json(r.data);
  }catch(e){res.status(500).json({success:false,message:"Query failed"});}
});

async function handleWithdraw(req,res){
  try{
    const amt=money2(req.body.amount);
    const bank=String(req.body.bank||'').trim();
    const accountNumber=String(req.body.accountNumber||req.body.acct||'').trim();
    const accountName=String(req.body.accountName||req.body.acctName||"").trim();
    if(!amt||!bank||!accountNumber)return res.json({success:false,message:"Missing: amount / bank / accountNumber"});
    if(!/^\d{10}$/.test(accountNumber))return res.json({success:false,message:"Enter 10-digit account number"});
    if(amt<500)return res.json({success:false,message:"Minimum withdraw ₦500.00"});
    if(amt>1000000)return res.json({success:false,message:"Maximum withdraw ₦1,000,000"});
    const idem=req.body.idempotencyKey?hashKey(req.uid+"_"+req.body.idempotencyKey):null;
    if(idem){
      const claim=await db.ref(`withdrawClaims/${idem}`).transaction(current=>{
        if(current)return;
        return{uid:req.uid,amount:amt,status:'processing',at:Date.now()};
      });
      if(!claim.committed){
        const w=await getWallet(req.uid);
        return res.json({success:true,message:"Already processed",balance:w.balance});
      }
    }
    if(!await changeWallet(req.uid,-amt)){
      if(idem)await db.ref(`withdrawClaims/${idem}`).remove().catch(()=>{});
      return res.json({success:false,message:"Insufficient balance"});
    }
    const id=Date.now().toString()+"_"+crypto.randomBytes(3).toString('hex');
    await db.ref(`withdrawRequests/${id}`).set({uid:req.uid,email:req.email,amount:amt,bank,accountNumber,accountName,status:"pending",at:Date.now()});
    await addHistory(req.uid,{title:"Withdraw Request",amount:-amt,type:"withdraw",method:"Bank Withdraw",desc:`Withdraw to ${bank} ${accountNumber}`,status:"pending"});
    await notifyUser(req.uid,"⏳ Withdraw Requested",`${fmtNGN(amt)} withdraw go enter ${bank} soon`);
    const w=await getWallet(req.uid);
    res.json({success:true,message:"Withdraw requested. Admin go approve in 24-48h",balance:w.balance,withdrawId:id});
  }catch(e){res.status(500).json({success:false,message:"Withdraw failed"});}
}
app.post("/api/withdraw/request",authMiddleware,handleWithdraw);
app.post("/api/wallet/withdraw",authMiddleware,handleWithdraw);

async function activeFlashPrice(itemId,normalPrice){
  const snap=await db.ref("flashSales").orderByChild("productId").equalTo(itemId).once("value");
  let best=null;
  snap.forEach(c=>{
    const f=c.val();
    const price=money2(f.price);
    if(f.endsAt>Date.now()&&price>0&&price<normalPrice&&(!best||price<best))best=price;
  });
  return best;
}
app.post("/api/promo/validate",authMiddleware,async(req,res)=>{
  const code=String(req.body.code||'').trim().toUpperCase();
  const amount=money2(req.body.amount||0);
  const promo=PROMO_CODES[code];
  if(!promo)return res.json({success:false,message:"Invalid promo code"});
  const discount=money2(Math.min(amount*promo.percent/100,promo.max));
  res.json({success:true,code,percent:promo.percent,discount,message:`Promo applied: ${promo.percent}% off`});
});
app.post("/api/escrow/create",authMiddleware,async(req,res)=>{
  let stockReserved=false,debited=false,claimPath=null,itemId=null,amt=0;
  try{
    const missing=validate(req.body,["itemId"]);
    if(missing)return res.json({success:false,message:"Missing: "+missing});
    itemId=String(req.body.itemId);
    const itemSnap=await db.ref(`market/${itemId}`).once("value");
    if(!itemSnap.exists())return res.json({success:false,message:"Item not found"});
    const item=itemSnap.val();
    const sellerId=item.seller||item.sellerId;
    const normalPrice=money2(item.price);
    if(!sellerId||normalPrice<=0)return res.json({success:false,message:"Invalid item"});
    if(sellerId===req.uid)return res.json({success:false,message:"Cannot buy your own item"});
    const itemAmount=await activeFlashPrice(itemId,normalPrice)||normalPrice;
    const deliveryState=String(req.body.deliveryState||'Other');
    const deliveryFee=DELIVERY_FEES[deliveryState]||3500;
    const promoCode=String(req.body.promoCode||'').toUpperCase();
    const promo=PROMO_CODES[promoCode];
    const discount=promo?money2(Math.min(itemAmount*promo.percent/100,promo.max)):0;
    amt=money2(itemAmount+deliveryFee-discount);
    const idem=req.body.idempotencyKey?hashKey(req.uid+"_"+req.body.idempotencyKey):hashKey(req.uid+"_"+itemId+"_"+Date.now());
    claimPath=`escrowClaims/${idem}`;
    const orderId="esc_"+idem.slice(0,24);
    const claim=await db.ref(claimPath).transaction(current=>{
      if(current)return;
      return{uid:req.uid,itemId,sellerId,amount:amt,orderId,status:'processing',at:Date.now()};
    });
    if(!claim.committed){
      const existing=(await db.ref(claimPath).once("value")).val();
      return res.json({success:true,message:"Order already created",orderId:existing?.orderId||orderId,amount:existing?.amount||amt,sellerId:existing?.sellerId||sellerId});
    }
    if(item.stock!==undefined&&item.stock!==null){
      const stockResult=await db.ref(`market/${itemId}/stock`).transaction(current=>{
        const stock=Number(current);
        if(!Number.isFinite(stock)||stock<=0)return;
        return stock-1;
      });
      if(!stockResult.committed){
        await db.ref(claimPath).remove().catch(()=>{});
        return res.json({success:false,message:"Out of stock"});
      }
      stockReserved=true;
    }
    debited=await changeWallet(req.uid,-amt);
    if(!debited){
      if(stockReserved)await db.ref(`market/${itemId}/stock`).transaction(current=>(Number(current)||0)+1);
      stockReserved=false;
      await db.ref(claimPath).remove().catch(()=>{});
      return res.json({success:false,message:"Insufficient balance"});
    }
    await db.ref(`escrowOrders/${orderId}`).set({
      buyerId:req.uid,buyerEmail:req.email,sellerId,itemId,
      title:item.title||'Item',amount:amt,itemAmount,deliveryFee,deliveryState,discount,promoCode,
      normalPrice,flash:itemAmount<normalPrice,deliveryStatus:'pending',
      stockReserved,status:"held",at:Date.now()
    });
    await db.ref(claimPath).update({status:'completed',completedAt:Date.now()});
    debited=false;stockReserved=false;
    await addHistory(req.uid,{title:"Escrow Held",amount:-amt,type:"escrow",method:"Marketplace",desc:`Escrow for item ${itemId}`});
    await notifyUser(sellerId,"🛒 New Order",`Someone order your item for ${fmtNGN(itemAmount)}. Ship am now!`);
    res.json({success:true,message:"Order created. Money dey held for escrow.",orderId,amount:amt,itemAmount,deliveryFee,discount,sellerId});
  }catch(e){
    if(debited&&amt>0)await changeWallet(req.uid,amt).catch(()=>{});
    if(stockReserved&&itemId)await db.ref(`market/${itemId}/stock`).transaction(current=>(Number(current)||0)+1).catch(()=>{});
    if(claimPath)await db.ref(claimPath).remove().catch(()=>{});
    res.status(500).json({success:false,message:"Escrow create failed"});
  }
});
app.get("/api/escrow/mine",authMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("escrowOrders").once("value")).val()||{};
    const list=Object.keys(data).map(id=>({id,...data[id]}))
      .filter(o=>o.buyerId===req.uid||o.sellerId===req.uid)
      .sort((a,b)=>(b.at||0)-(a.at||0));
    res.json({success:true,list});
  }catch(e){res.status(500).json({success:false,message:"Orders load failed"});}
});
app.post("/api/escrow/status",authMiddleware,async(req,res)=>{
  try{
    const{orderId,status}=req.body;
    if(!['packed','shipped','delivered'].includes(status))return res.json({success:false,message:"Invalid status"});
    const order=(await db.ref(`escrowOrders/${orderId}`).once("value")).val();
    if(!order)return res.json({success:false,message:"Order not found"});
    if(order.sellerId!==req.uid)return res.status(403).json({success:false,message:"Only seller fit update"});
    if(order.status!=='held')return res.json({success:false,message:"Order no dey escrow"});
    await db.ref(`escrowOrders/${orderId}`).update({deliveryStatus:status,deliveryUpdatedAt:Date.now()});
    await notifyUser(order.buyerId,"📦 Order Update",`Your order don ${status}`);
    res.json({success:true,message:"Order "+status});
  }catch(e){res.status(500).json({success:false,message:"Status update failed"});}
});
app.post("/api/escrow/release",authMiddleware,async(req,res)=>{
  try{
    const{orderId}=req.body;
    if(!orderId)return res.json({success:false,message:"orderId missing"});
    const existing=(await db.ref(`escrowOrders/${orderId}`).once("value")).val();
    if(!existing)return res.json({success:false,message:"Order not found"});
    if(existing.buyerId!==req.uid)return res.status(403).json({success:false,message:"Only buyer fit confirm delivery"});
    const order=await transitionStatus(`escrowOrders/${orderId}`,"held","released",{releasedBy:req.uid,releasedAt:Date.now()});
    if(!order)return res.json({success:false,message:"Order already processed"});
    const amt=money2(order.itemAmount||order.amount);
    if(!await changeWallet(order.sellerId,amt)){
      await db.ref(`escrowOrders/${orderId}`).update({status:"held",releaseError:"seller credit failed"});
      return res.status(500).json({success:false,message:"Seller credit failed"});
    }
    await addHistory(order.sellerId,{title:"Escrow Released",amount:amt,type:"sale",method:"Marketplace",desc:`Sale for item ${order.itemId}`});
    await notifyUser(order.sellerId,"💰 Escrow Released",`${fmtNGN(amt)} don enter your wallet`);
    res.json({success:true,message:"Money released to seller"});
  }catch(e){res.status(500).json({success:false,message:"Escrow release failed"});}
});
app.post("/api/escrow/cancel",authMiddleware,async(req,res)=>{
  try{
    const{orderId}=req.body;
    if(!orderId)return res.json({success:false,message:"orderId missing"});
    const existing=(await db.ref(`escrowOrders/${orderId}`).once("value")).val();
    if(!existing)return res.json({success:false,message:"Order not found"});
    if(existing.buyerId!==req.uid&&existing.sellerId!==req.uid&&!await isAdminUid(req.uid))return res.status(403).json({success:false,message:"Not your order"});
    const order=await transitionStatus(`escrowOrders/${orderId}`,"held","cancelled",{cancelledBy:req.uid,cancelledAt:Date.now()});
    if(!order)return res.json({success:false,message:"Order already processed"});
    const amt=money2(order.amount);
    if(!await changeWallet(order.buyerId,amt)){
      await db.ref(`escrowOrders/${orderId}`).update({status:"held",cancelError:"buyer refund failed"});
      return res.status(500).json({success:false,message:"Buyer refund failed"});
    }
    if(order.stockReserved)await db.ref(`market/${order.itemId}/stock`).transaction(current=>(Number(current)||0)+1).catch(()=>{});
    await addHistory(order.buyerId,{title:"Escrow Refund",amount:amt,type:"sale",method:"Marketplace",desc:`Refund for item ${order.itemId}`});
    await notifyUser(order.buyerId,"↩️ Order Cancelled",`${fmtNGN(amt)} refunded`);
    res.json({success:true,message:"Order cancelled, money refunded"});
  }catch(e){res.status(500).json({success:false,message:"Escrow cancel failed"});}
});

app.post("/api/username/check",authMiddleware,async(req,res)=>{
  const username=String(req.body.username||'').trim().toLowerCase().replace(/^@/,'');
  if(!/^[a-z0-9_]{3,20}$/.test(username))return res.json({success:false,message:"Username must be 3-20 letters, numbers or _"});
  const snap=await db.ref("publicProfiles").orderByChild("username").equalTo(username).limitToFirst(1).once("value");
  let owner=null;snap.forEach(c=>owner=c.key);
  if(owner&&owner!==req.uid)return res.json({success:true,available:false,message:"Username don taken"});
  res.json({success:true,available:true,username,message:"Username available ✅"});
});
app.post("/api/username/change",authMiddleware,async(req,res)=>{
  try{
    const username=String(req.body.username||'').trim().toLowerCase().replace(/^@/,'');
    if(!/^[a-z0-9_]{3,20}$/.test(username))return res.json({success:false,message:"Username must be 3-20 letters, numbers or _"});
    const claim=await db.ref(`usernames/${username}`).transaction(current=>{
      if(current&&current!==req.uid)return;
      return req.uid;
    });
    if(!claim.committed)return res.json({success:false,message:"Username don taken"});
    const old=(await db.ref(`users/${req.uid}/username`).once("value")).val();
    await db.ref(`users/${req.uid}/username`).set(username);
    await db.ref(`publicProfiles/${req.uid}/username`).set(username);
    if(old&&old!==username)await db.ref(`usernames/${old}`).remove().catch(()=>{});
    res.json({success:true,username,message:"Username updated ✅"});
  }catch(e){res.status(500).json({success:false,message:"Username change failed"});}
});
app.post("/api/account/delete",authMiddleware,async(req,res)=>{
  try{
    const uid=req.uid;
    const [postsSnap,marketSnap]=await Promise.all([
      db.ref("posts").orderByChild("uid").equalTo(uid).once("value"),
      db.ref("market").orderByChild("seller").equalTo(uid).once("value")
    ]);
    const jobs=[];
    postsSnap.forEach(c=>jobs.push(db.ref(`posts/${c.key}`).remove()));
    marketSnap.forEach(c=>jobs.push(db.ref(`market/${c.key}`).remove()));
    jobs.push(
      db.ref(`publicProfiles/${uid}`).remove(),
      db.ref(`fcmTokens/${uid}`).remove(),
      db.ref(`friends/${uid}`).remove(),
      db.ref(`blocked/${uid}`).remove(),
      db.ref(`userChats/${uid}`).remove(),
      db.ref(`users/${uid}`).remove()
    );
    await Promise.all(jobs);
    await admin.auth().deleteUser(uid).catch(()=>{});
    res.json({success:true,message:"Account deleted"});
  }catch(e){res.status(500).json({success:false,message:"Account delete failed"});}
});

app.post("/api/referral/claim",authMiddleware,async(req,res)=>{
  try{
    const code=String(req.body.code||'').trim().toUpperCase();
    if(!code)return res.json({success:false,message:"Referral code missing"});
    let referrerUid=null;
    const byCode=await db.ref("users").orderByChild("referralCode").equalTo(code).limitToFirst(1).once("value");
    if(byCode.exists())byCode.forEach(c=>{referrerUid=c.key;});
    if(!referrerUid){
      const byUid=await db.ref(`users/${code}`).once("value");
      if(byUid.exists())referrerUid=code;
    }
    if(!referrerUid)return res.json({success:false,message:"Invalid code"});
    if(referrerUid===req.uid)return res.json({success:false,message:"Cannot refer yourself"});
    const claim=await db.ref(`referralClaims/${req.uid}`).transaction(current=>{
      if(current)return;
      return{referrer:referrerUid,status:'processing',at:Date.now()};
    });
    if(!claim.committed)return res.json({success:false,message:"Already claimed"});
    const bonus=100;
    if(!await changeWallet(referrerUid,bonus)){
      await db.ref(`referralClaims/${req.uid}`).remove().catch(()=>{});
      return res.status(500).json({success:false,message:"Referral bonus failed"});
    }
    await db.ref(`referralClaims/${req.uid}`).update({status:'completed',completedAt:Date.now()});
    await db.ref(`referrals/${referrerUid}`).push({newUser:req.uid,email:req.email,at:Date.now()});
    await addEarnHistory(referrerUid,'referral',bonus,'Referral bonus','done');
    await addHistory(referrerUid,{title:"Referral Bonus",amount:bonus,type:"referral",method:"Referral",desc:`Referral from ${req.email}`});
    await notifyUser(referrerUid,"🎁 Referral Bonus",`You earn ${fmtNGN(bonus)} from referral!`);
    res.json({success:true,message:`Referral claimed. Referrer earn ${fmtNGN(bonus)}`});
  }catch(e){res.status(500).json({success:false,message:"Referral failed"});}
});

async function addEarnHistory(uid,type,amount,desc,status='done'){
  const ref=await db.ref(`earnHistory/${uid}`).push({type,amount:money2(amount),desc,status,createdAt:Date.now()});
  return ref.key;
}
app.get("/api/earn/summary",authMiddleware,async(req,res)=>{
  try{
    const [histSnap,userSnap,refSnap]=await Promise.all([
      db.ref(`earnHistory/${req.uid}`).once("value"),
      db.ref(`users/${req.uid}`).once("value"),
      db.ref(`referrals/${req.uid}`).once("value")
    ]);
    const history=[];let total=0,pending=0;
    histSnap.forEach(c=>{const v=c.val();history.push({id:c.key,...v});total=money2(total+money2(v.amount));if(v.status==='pending')pending=money2(pending+money2(v.amount));});
    history.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
    const user=userSnap.val()||{},refs=refSnap.val()||{};
    res.json({success:true,total,pending,balance:money2(user.wallet||0),history:history.slice(0,30),referralCode:user.referralCode||req.uid,referralCount:Object.keys(refs).length,referralEarned:money2(Object.keys(refs).length*100)});
  }catch(e){res.status(500).json({success:false,message:"Earn summary failed"});}
});
app.post("/api/earn/gigs",authMiddleware,async(req,res)=>{
  try{
    const title=String(req.body.title||'').trim().slice(0,120),price=money2(req.body.price);
    if(!title||price<100)return res.json({success:false,message:"Enter title and price from ₦100"});
    const user=(await db.ref(`users/${req.uid}`).once("value")).val()||{};
    const ref=await db.ref("earn/gigs").push({uid:req.uid,name:user.name||'User',title,price,category:String(req.body.category||'Other').slice(0,40),area:String(req.body.area||'Online').slice(0,80),delivery:String(req.body.delivery||'1 day').slice(0,40),desc:String(req.body.desc||'').slice(0,1000),status:'active',createdAt:Date.now()});
    res.json({success:true,id:ref.key,message:"Gig published"});
  }catch(e){res.status(500).json({success:false,message:"Gig create failed"});}
});
app.post("/api/earn/gigs/:id/delete",authMiddleware,async(req,res)=>{
  try{
    const snap=await db.ref(`earn/gigs/${req.params.id}`).once("value");
    if(!snap.exists())return res.json({success:false,message:"Gig not found"});
    if(snap.val().uid!==req.uid&&!await isAdminUid(req.uid))return res.status(403).json({success:false,message:"Not your gig"});
    await db.ref(`earn/gigs/${req.params.id}`).remove();res.json({success:true,message:"Deleted"});
  }catch(e){res.status(500).json({success:false,message:"Delete failed"});}
});
app.post("/api/earn/gigs/:id/hire",authMiddleware,async(req,res)=>{
  let debited=false,amt=0,claimPath=null;
  try{
    const snap=await db.ref(`earn/gigs/${req.params.id}`).once("value"),g=snap.val();
    if(!g||g.status!=='active')return res.json({success:false,message:"Gig no dey again"});
    if(g.uid===req.uid)return res.json({success:false,message:"You no fit hire yourself"});
    amt=money2(g.price);
    const idem=hashKey(req.uid+'_'+(req.body.idempotencyKey||req.params.id+'_'+Date.now()));
    claimPath=`earnGigClaims/${idem}`;
    const claim=await db.ref(claimPath).transaction(c=>c?undefined:{uid:req.uid,gigId:req.params.id,amount:amt,status:'processing',at:Date.now()});
    if(!claim.committed)return res.json({success:true,message:"Order already created"});
    debited=await changeWallet(req.uid,-amt);
    if(!debited){await db.ref(claimPath).remove();return res.json({success:false,message:"Wallet balance no reach"});}
    const fee=money2(amt*0.10),workerPay=money2(amt-fee);
    const ref=await db.ref("earn/gigOrders").push({gigId:req.params.id,buyerUid:req.uid,workerUid:g.uid,title:g.title,amount:amt,fee,workerPay,status:'escrow',createdAt:Date.now()});
    await db.ref(claimPath).update({status:'completed',orderId:ref.key});debited=false;
    await addHistory(req.uid,{title:"Gig Escrow",amount:-amt,type:"escrow",method:"Earn",desc:`Gig: ${g.title}`});
    await notifyUser(g.uid,"🧑‍💻 New Gig Order",`New gig order: ${g.title}`);
    res.json({success:true,message:"Escrow paid ✅ Worker go deliver, then you approve.",orderId:ref.key});
  }catch(e){
    if(debited&&amt>0)await changeWallet(req.uid,amt).catch(()=>{});
    if(claimPath)await db.ref(claimPath).remove().catch(()=>{});
    res.status(500).json({success:false,message:"Gig hire failed"});
  }
});
app.get("/api/earn/gig-orders/mine",authMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("earn/gigOrders").once("value")).val()||{};
    const list=Object.keys(data)
      .map(id=>({id,...data[id]}))
      .filter(o=>o.buyerUid===req.uid||o.workerUid===req.uid)
      .sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
    res.json({success:true,list});
  }catch(e){res.status(500).json({success:false,message:"Gig orders load failed"});}
});
app.post("/api/earn/gig-orders/:id/approve",authMiddleware,async(req,res)=>{
  try{
    const snap=await db.ref(`earn/gigOrders/${req.params.id}`).once("value"),o=snap.val();
    if(!o)return res.json({success:false,message:"Order not found"});
    if(o.buyerUid!==req.uid)return res.status(403).json({success:false,message:"Only buyer fit approve"});
    const done=await transitionStatus(`earn/gigOrders/${req.params.id}`,"escrow","done",{completedAt:Date.now()});
    if(!done)return res.json({success:false,message:"Order no dey escrow"});
    if(!await changeWallet(done.workerUid,money2(done.workerPay))){
      await db.ref(`earn/gigOrders/${req.params.id}`).update({status:'escrow'});
      return res.status(500).json({success:false,message:"Worker credit failed"});
    }
    await addHistory(done.workerUid,{title:"Gig Payment",amount:money2(done.workerPay),type:"sale",method:"Earn",desc:`Gig: ${done.title}`});
    await addEarnHistory(done.workerUid,'gig',done.workerPay,'Gig: '+done.title,'done');
    await notifyUser(done.workerUid,"💰 Gig Paid",`${fmtNGN(done.workerPay)} don enter your wallet`);
    res.json({success:true,message:"Worker don collect "+fmtNGN(done.workerPay)+" ✅"});
  }catch(e){res.status(500).json({success:false,message:"Gig approve failed"});}
});
app.post("/api/earn/tasks/:id/submit",authMiddleware,async(req,res)=>{
  try{
    const task=(await db.ref(`earn/sponsoredTasks/${req.params.id}`).once("value")).val();
    if(!task||task.status!=='active'||Number(task.slotsLeft||0)<=0)return res.json({success:false,message:"Task no dey available"});
    const proofUrl=String(req.body.proofUrl||'');
    if(!proofUrl||proofUrl.length>1000000)return res.json({success:false,message:"Proof missing or too big"});
    const claim=await db.ref(`earnTaskClaims/${hashKey(req.uid+'_'+req.params.id)}`).transaction(c=>{
      if(c&&c.status!=='rejected')return;
      return{uid:req.uid,taskId:req.params.id,status:'pending',at:Date.now()};
    });
    if(!claim.committed)return res.json({success:false,message:"You don submit this task before"});
    const user=(await db.ref(`users/${req.uid}`).once("value")).val()||{};
    const historyKey=await addEarnHistory(req.uid,'task',task.reward,'Sponsored task pending','pending');
    await db.ref("earn/taskSubmissions").push({taskId:req.params.id,uid:req.uid,name:user.name||'User',reward:money2(task.reward),proofUrl,historyKey,status:'pending',createdAt:Date.now()});
    res.json({success:true,message:"Proof submitted"});
  }catch(e){res.status(500).json({success:false,message:"Task submit failed"});}
});
app.post("/api/admin/earn/tasks",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const title=String(req.body.title||'').trim().slice(0,120),desc=String(req.body.desc||'').trim().slice(0,1000),link=String(req.body.link||'').trim();
    const reward=money2(req.body.reward),slots=Math.floor(Number(req.body.slots));
    if(!title||!desc)return res.json({success:false,message:"Enter task title and instruction"});
    if(reward<50)return res.json({success:false,message:"Reward must reach ₦50"});
    if(!slots||slots<1)return res.json({success:false,message:"Enter slots"});
    if(link&&!/^https:\/\//.test(link))return res.json({success:false,message:"Task link must start with https://"});
    const ref=await db.ref("earn/sponsoredTasks").push({title,desc,link,reward,slots,slotsLeft:slots,status:'active',createdAt:Date.now()});
    await adminAudit(req,"earn-task-create",{id:ref.key,reward,slots});
    res.json({success:true,id:ref.key,message:"Task published"});
  }catch(e){res.status(500).json({success:false,message:"Task create failed"});}
});
app.post("/api/admin/earn/tasks/:id/delete",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    await db.ref(`earn/sponsoredTasks/${req.params.id}`).remove();
    await adminAudit(req,"earn-task-delete",{id:req.params.id});
    res.json({success:true,message:"Task deleted"});
  }catch(e){res.status(500).json({success:false,message:"Task delete failed"});}
});
app.get("/api/admin/earn/task-submissions",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("earn/taskSubmissions").once("value")).val()||{};
    res.json({success:true,list:Object.keys(data).map(id=>({id,...data[id]})).filter(x=>x.status==='pending').reverse()});
  }catch(e){res.status(500).json({success:false,message:"Submissions load failed"});}
});
app.post("/api/admin/earn/task-submissions/:id/approve",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const snap=await db.ref(`earn/taskSubmissions/${req.params.id}`).once("value"),s=snap.val();
    if(!s||s.status!=='pending')return res.json({success:false,message:"Submission no dey pending"});
    const slot=await db.ref(`earn/sponsoredTasks/${s.taskId}/slotsLeft`).transaction(n=>Number(n||0)>0?Number(n)-1:undefined);
    if(!slot.committed)return res.json({success:false,message:"Task slots don finish"});
    const done=await transitionStatus(`earn/taskSubmissions/${req.params.id}`,"pending","approved",{approvedAt:Date.now(),approvedBy:req.uid});
    if(!done){
      await db.ref(`earn/sponsoredTasks/${s.taskId}/slotsLeft`).transaction(n=>Number(n||0)+1);
      return res.json({success:false,message:"Already processed"});
    }
    if(!await changeWallet(done.uid,money2(done.reward))){
      await db.ref(`earn/taskSubmissions/${req.params.id}`).update({status:'pending'});
      await db.ref(`earn/sponsoredTasks/${s.taskId}/slotsLeft`).transaction(n=>Number(n||0)+1);
      return res.status(500).json({success:false,message:"Wallet credit failed"});
    }
    await db.ref(`earnTaskClaims/${hashKey(done.uid+'_'+done.taskId)}`).update({status:'approved'});
    if(done.historyKey)await db.ref(`earnHistory/${done.uid}/${done.historyKey}`).update({status:'done',desc:'Sponsored task approved'});
    await addHistory(done.uid,{title:"Sponsored Task",amount:money2(done.reward),type:"bonus",method:"Earn",desc:"Sponsored task approved"});
    await notifyUser(done.uid,"💰 Task Approved",`${fmtNGN(done.reward)} don enter your wallet`);
    await adminAudit(req,"earn-task-approve",{id:req.params.id,uid:done.uid,amount:done.reward});
    res.json({success:true,message:"Paid "+fmtNGN(done.reward)});
  }catch(e){res.status(500).json({success:false,message:"Task approve failed"});}
});
app.post("/api/admin/earn/task-submissions/:id/reject",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const done=await transitionStatus(`earn/taskSubmissions/${req.params.id}`,"pending","rejected",{rejectedAt:Date.now(),rejectedBy:req.uid});
    if(!done)return res.json({success:false,message:"Submission no dey pending"});
    await db.ref(`earnTaskClaims/${hashKey(done.uid+'_'+done.taskId)}`).update({status:'rejected'});
    if(done.historyKey)await db.ref(`earnHistory/${done.uid}/${done.historyKey}`).remove();
    await adminAudit(req,"earn-task-reject",{id:req.params.id,uid:done.uid});
    res.json({success:true,message:"Submission rejected"});
  }catch(e){res.status(500).json({success:false,message:"Task reject failed"});}
});
app.get("/api/admin/earn/gig-orders",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("earn/gigOrders").limitToLast(30).once("value")).val()||{};
    res.json({success:true,list:Object.keys(data).map(id=>({id,...data[id]})).reverse()});
  }catch(e){res.status(500).json({success:false,message:"Gig orders load failed"});}
});

app.get("/api/admin/stats",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const[usersSnap,ordersSnap,withdrawSnap,postsSnap]=await Promise.all([
      db.ref("users").once("value"),
      db.ref("escrowOrders").once("value"),
      db.ref("withdrawRequests").once("value"),
      db.ref("posts").once("value")
    ]);
    const users=usersSnap.val()||{},orders=ordersSnap.val()||{},withdraws=withdrawSnap.val()||{};
    let totalWallet=0;
    for(let k in users)totalWallet=money2(totalWallet+money2(users[k].wallet||0));
    res.json({success:true,totalUsers:Object.keys(users).length,totalWallet,totalOrders:Object.keys(orders).length,totalPosts:postsSnap.numChildren(),pendingWithdraws:Object.values(withdraws).filter(w=>w.status==="pending").length});
  }catch(e){res.status(500).json({success:false,message:"Stats failed"});}
});
app.get("/api/admin/users",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const users=(await db.ref("users").once("value")).val()||{};
    res.json({success:true,users:Object.keys(users).map(uid=>({
      uid,name:users[uid].name||'',email:users[uid].email||'',phone:users[uid].phone||'',
      wallet:money2(users[uid].wallet||0),isAdmin:!!users[uid].isAdmin,banned:!!users[uid].banned,
      verified:!!users[uid].verified,createdAt:users[uid].createdAt||null
    }))});
  }catch(e){res.status(500).json({success:false,message:"Users load failed"});}
});
app.post("/api/admin/give-money",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const{uid,reason}=req.body,amt=money2(req.body.amount);
    if(!uid||!amt)return res.json({success:false,message:"uid + amount needed"});
    if(Math.abs(amt)>1000000)return res.json({success:false,message:"Amount too big"});
    if(!await changeWallet(uid,amt))return res.json({success:false,message:"Insufficient balance for debit"});
    await addHistory(uid,{title:"Admin Bonus",amount:amt,type:"bonus",method:"Admin",desc:reason||"Admin gave money"});
    await adminAudit(req,"give-money",{uid,amount:amt,reason:reason||''});
    await notifyUser(uid,"💰 Admin Bonus",`Admin give you ${fmtNGN(amt)} - ${reason||""}`);
    res.json({success:true,message:`Gave ${fmtNGN(amt)}`});
  }catch(e){res.status(500).json({success:false,message:"Give money failed"});}
});
app.post("/api/admin/ban",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const{uid,reason}=req.body;
    if(!uid)return res.json({success:false,message:"uid missing"});
    if(uid===OWNER_UID)return res.status(403).json({success:false,message:"Cannot ban owner"});
    const cur=(await db.ref(`users/${uid}/banned`).once("value")).val()===true;
    await db.ref(`users/${uid}/banned`).set(!cur);
    await adminAudit(req,cur?"unban":"ban",{uid,reason:reason||''});
    res.json({success:true,message:cur?"User unbanned":"User banned"});
  }catch(e){res.status(500).json({success:false,message:"Ban failed"});}
});
app.post("/api/admin/unban",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    await db.ref(`users/${req.body.uid}/banned`).set(false);
    await adminAudit(req,"unban",{uid:req.body.uid});
    res.json({success:true,message:"User unbanned"});
  }catch(e){res.status(500).json({success:false,message:"Unban failed"});}
});
app.post("/api/admin/make-admin",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    await db.ref(`users/${req.body.uid}/isAdmin`).set(true);
    await adminAudit(req,"make-admin",{uid:req.body.uid});
    res.json({success:true,message:"User now admin"});
  }catch(e){res.status(500).json({success:false,message:"Make admin failed"});}
});
app.post("/api/admin/remove-admin",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    if(req.body.uid===OWNER_UID)return res.status(403).json({success:false,message:"Cannot remove owner"});
    await db.ref(`users/${req.body.uid}/isAdmin`).set(false);
    await adminAudit(req,"remove-admin",{uid:req.body.uid});
    res.json({success:true,message:"Admin removed"});
  }catch(e){res.status(500).json({success:false,message:"Remove admin failed"});}
});
app.post("/api/admin/withdraw/approve",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const wd=await transitionStatus(`withdrawRequests/${req.body.id}`,"pending","approved",{approvedBy:req.uid,approvedAt:Date.now()});
    if(!wd)return res.json({success:false,message:"Withdraw not pending"});
    await adminAudit(req,"withdraw-approve",{id:req.body.id,uid:wd.uid,amount:wd.amount});
    await notifyUser(wd.uid,"✅ Withdraw Approved",`Your ${fmtNGN(wd.amount)} withdraw don approve`);
    res.json({success:true,message:"Withdraw approved"});
  }catch(e){res.status(500).json({success:false,message:"Withdraw approve failed"});}
});
app.post("/api/admin/withdraw/reject",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const wd=await transitionStatus(`withdrawRequests/${req.body.id}`,"pending","rejected",{rejectedBy:req.uid,rejectedAt:Date.now()});
    if(!wd)return res.json({success:false,message:"Withdraw not pending"});
    if(!await changeWallet(wd.uid,money2(wd.amount))){
      await db.ref(`withdrawRequests/${req.body.id}`).update({status:"pending",refundError:true});
      return res.status(500).json({success:false,message:"Refund failed"});
    }
    await addHistory(wd.uid,{title:"Withdraw Refund",amount:money2(wd.amount),type:"topup",method:"Bank Withdraw",desc:"Withdraw rejected refund"});
    await adminAudit(req,"withdraw-reject",{id:req.body.id,uid:wd.uid,amount:wd.amount});
    await notifyUser(wd.uid,"❌ Withdraw Rejected",`Your ${fmtNGN(wd.amount)} withdraw reject, money refunded`);
    res.json({success:true,message:"Withdraw rejected + refunded"});
  }catch(e){res.status(500).json({success:false,message:"Withdraw reject failed"});}
});
app.post("/api/admin/opay/approve",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const d=await transitionStatus(`opayManual/${req.body.id}`,"pending","approved",{approvedBy:req.uid,approvedAt:Date.now()});
    if(!d)return res.json({success:false,message:"OPay payment not pending"});
    if(!await changeWallet(d.uid,money2(d.amount))){
      await db.ref(`opayManual/${req.body.id}`).update({status:"pending",creditError:true});
      return res.status(500).json({success:false,message:"Wallet credit failed"});
    }
    await addHistory(d.uid,{title:"OPay Top-up",amount:money2(d.amount),type:"topup",method:"OPay",desc:`OPay ${d.ref}`});
    await adminAudit(req,"opay-approve",{id:req.body.id,uid:d.uid,amount:d.amount});
    await notifyUser(d.uid,"💰 OPay Top-up Approved",`${fmtNGN(d.amount)} added`);
    res.json({success:true,message:"OPay approved"});
  }catch(e){res.status(500).json({success:false,message:"OPay approve failed"});}
});
app.post("/api/admin/broadcast",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const{title,body}=req.body;
    if(!title||!body)return res.json({success:false,message:"title + body needed"});
    const users=(await db.ref("users").once("value")).val()||{},uids=Object.keys(users);
    for(let i=0;i<uids.length;i+=20){
      await Promise.all(uids.slice(i,i+20).map(uid=>notifyUser(uid,String(title).slice(0,100),String(body).slice(0,500),{type:"broadcast"})));
    }
    await db.ref(`broadcasts`).push({title,body,text:body,by:req.uid,at:Date.now(),time:Date.now()});
    await adminAudit(req,"broadcast",{title,count:uids.length});
    res.json({success:true,message:`Broadcast sent to ${uids.length} users`});
  }catch(e){res.status(500).json({success:false,message:"Broadcast failed"});}
});
app.post("/api/admin/delete-post",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    await db.ref(`posts/${req.body.id}`).remove();
    await adminAudit(req,"delete-post",{id:req.body.id});
    res.json({success:true,message:"Post deleted"});
  }catch(e){res.status(500).json({success:false,message:"Delete post failed"});}
});
app.post("/api/admin/delete-market",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    await db.ref(`market/${req.body.id}`).remove();
    await adminAudit(req,"delete-market",{id:req.body.id});
    res.json({success:true,message:"Market item deleted"});
  }catch(e){res.status(500).json({success:false,message:"Delete market failed"});}
});
app.get("/api/admin/opay/list",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("opayManual").once("value")).val()||{};
    res.json({success:true,list:Object.keys(data).map(id=>({id,...data[id]})).reverse()});
  }catch(e){res.status(500).json({success:false,message:"OPay list failed"});}
});
app.get("/api/admin/withdraw/list",authMiddleware,adminMiddleware,async(req,res)=>{
  try{
    const data=(await db.ref("withdrawRequests").once("value")).val()||{};
    res.json({success:true,list:Object.keys(data).map(id=>({id,...data[id]})).reverse()});
  }catch(e){res.status(500).json({success:false,message:"Withdraw list failed"});}
});

app.use((req,res)=>res.status(404).json({success:false,message:"Route not found: "+req.path}));
const PORT=process.env.PORT||3000;
app.listen(PORT,()=>console.log(`ClevelUp Backend running on port ${PORT}`));

