import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {sheetApiFixture} from './sheetApiFixture.mjs';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
const output=fs.mkdtempSync(path.join(os.tmpdir(),'pet-loft-worker-test-'));
const script=path.join(output,'worker.mjs');
await build({stdin:{contents:'import {handleApi} from "./server/api.ts";export default {fetch(request,env){return handleApi({request,env,params:{}})}}',resolveDir:new URL('..',import.meta.url).pathname},bundle:true,format:'esm',platform:'browser',outfile:script});
test('Cloudflare runtime initializes D1, verifies hashed logins and enforces server permissions',async()=>{
 const google=sheetApiFixture();
 const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:fs.readFileSync(script,'utf8'),compatibilityDate:'2026-10-01',d1Databases:{DB:'test-db'},outboundService:request=>google.fetch(request),bindings:{AUTH_PEPPER:'test-pepper-that-is-longer-than-thirty-two-characters',INITIAL_BOSS_USERNAME:'boss',GOOGLE_SERVICE_ACCOUNT_EMAIL:'test@example.invalid',GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY:privateKey,GOOGLE_SHEET_ID:'test-sheet',INITIAL_BOSS_PASSWORD:'test-boss-password-only'}}));
 try{
  const db=await mf.getD1Database('DB');const sql=fs.readFileSync(new URL('../migrations/0001_hybrid_storage.sql',import.meta.url),'utf8');for(const statement of sql.replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean))await db.prepare(statement).run();
  const origin='https://shop.example';
  const publicResponse=await mf.dispatchFetch(origin+'/api/bootstrap?records=false');const publicData=await publicResponse.json();
  assert.equal(publicResponse.status,200,JSON.stringify(publicData));assert.equal(publicData.systemConfig.bossCredentials.passwordHash,undefined);assert.equal(publicData.systemConfig.directGoogleSheetUrl,undefined);
  const request=async(route,body,cookie='')=>mf.dispatchFetch(origin+'/api/'+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify(body)});
  const wrong=await request('login',{username:'boss',password:'incorrect-password',portal:'boss'});assert.equal(wrong.status,401);
  const signed=await request('login',{username:'boss',password:'test-boss-password-only',portal:'boss'});const signedData=await signed.json();assert.equal(signed.status,200,JSON.stringify(signedData));const cookie=signed.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Strict/);assert.match(cookie,/Secure/);
  const account=(await db.prepare('SELECT * FROM app_accounts').all()).results[0];assert.ok(!account.password_hash.includes('test-boss-password-only'));
  const unknown=await request('accounts',{name:'Staff',username:'staff',role:'Staff',password:'test-staff-password',active:true});assert.equal(unknown.status,403);
  const created=await request('accounts',{name:'Staff',username:'staff',role:'Staff',password:'test-staff-password',active:true},cookie);assert.equal(created.status,200,await created.text());
  const staffSigned=await request('login',{username:'staff',password:'test-staff-password',portal:'staff'});assert.equal(staffSigned.status,200);const staffCookie=staffSigned.headers.get('set-cookie');
  const forbidden=await mf.dispatchFetch(origin+'/api/settings',{method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json',Cookie:staffCookie},body:JSON.stringify({revision:1,updates:{staffCanManageCredit:true}})});assert.equal(forbidden.status,403);
  const csrf=await mf.dispatchFetch(origin+'/api/logout',{method:'POST',headers:{Origin:'https://other.example','Content-Type':'application/json',Cookie:cookie},body:'{}'});assert.equal(csrf.status,403);
  const check=await request('connection/check',{url:'https://docs.google.com/spreadsheets/d/test-sheet/edit'},cookie);assert.equal(check.status,200,await check.text());assert.equal(google.writes,0);
  const connection=await request('connection',{url:'https://docs.google.com/spreadsheets/d/test-sheet/edit',revision:1,prepare:true},cookie);assert.equal(connection.status,200,await connection.text());assert.equal(google.writes,1);
  const bookingInput={customerName:'Synthetic Customer',customerContact:'0123456789',primaryService:'Boarding',checkInDate:'2026-10-12',checkInTime:'10:00',checkOutDate:'2026-10-14',numberOfPets:1,pets:[{species:'Dog',weightBracket:'< 5kg',petName:'Synthetic Pet',preferredRoomType:'Studio'}],totalAmountOverride:0};
  const bookingCommand={action:'createCustomerBooking',data:bookingInput,requestId:randomUUID()};
  const booked=await request('commands',bookingCommand);const bookingData=await booked.json();assert.equal(booked.status,200,JSON.stringify(bookingData));assert.ok(bookingData.result.totalAmount>0);assert.equal(bookingData.customers,undefined);const writesAfterBooking=google.writes;
  await db.prepare("UPDATE app_requests SET state='pending' WHERE id=?").bind('public:'+bookingCommand.requestId).run();
  const repeat=await request('commands',bookingCommand);assert.equal(repeat.status,200,await repeat.text());assert.equal(google.writes,writesAfterBooking);assert.equal((await db.prepare('SELECT state FROM app_requests WHERE id=?').bind('public:'+bookingCommand.requestId).first()).state,'done');
  const recordResponse=await mf.dispatchFetch(origin+'/api/bootstrap',{headers:{Cookie:cookie}});const records=await recordResponse.json();assert.equal(records.bookings.length,1);assert.equal(records.customers.length,1);const customer=records.customers[0];
  const creditCommand={action:'addStoreCreditRecord',data:{topUpDate:'2026-10-10',contact:customer.contact,ownerName:customer.name,cashIn:100,bonusGift:0,totalCredit:0,paymentMethod:'Cash',remark:'Test only'},requestId:randomUUID()};
  const blockedCredit=await request('commands',creditCommand,staffCookie);assert.equal(blockedCredit.status,403);assert.equal(google.writes,writesAfterBooking);
  google.failAfterCommit=true;const uncertain=await request('commands',creditCommand,cookie);assert.equal(uncertain.status,503);const ambiguousWrites=google.writes;
  const confirmed=await request('commands',creditCommand,cookie);const confirmedData=await confirmed.json();assert.equal(confirmed.status,200,JSON.stringify(confirmedData));assert.equal(google.writes,ambiguousWrites);assert.equal(confirmedData.customers[0].storeCredit,100);assert.equal(confirmedData.storeCredits.length,1);
  const redeem=await request('commands',{action:'applyStoreCreditToBooking',id:bookingData.result.id,amount:25,requestId:randomUUID()},cookie);const redeemed=await redeem.json();assert.equal(redeem.status,200,JSON.stringify(redeemed));assert.equal(redeemed.customers[0].storeCredit,75);assert.equal(redeemed.bookings[0].finalPaid,25);
  const lookupWrong=await request('lookup',{reference:bookingData.result.bookingReference,contact:'0199999999'});assert.deepEqual((await lookupWrong.json()).bookings,[]);
  const lookupCorrect=await request('lookup',{reference:bookingData.result.bookingReference,contact:customer.contact});assert.equal((await lookupCorrect.json()).bookings.length,1);
  // The full application runs without an R2 binding. Upload requests cannot bypass the disabled UI.
  for(const session of ['',cookie,staffCookie]){
   const blockedUpload=await request('receipts',{dataUrl:'data:application/pdf;base64,'+Buffer.from('%PDF-1.4\nsynthetic test').toString('base64')},session);
   assert.equal(blockedUpload.status,403);assert.match((await blockedUpload.json()).error,/uploads are disabled/);
  }
  const legacyProof=await mf.dispatchFetch(origin+'/api/receipts/'+randomUUID(),{headers:{Cookie:cookie}});assert.equal(legacyProof.status,410);
  const configResponse=await mf.dispatchFetch(origin+'/api/bootstrap?records=false',{headers:{Cookie:cookie}});const configData=await configResponse.json();
  const reopen=await mf.dispatchFetch(origin+'/api/settings',{method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({revision:configData.revision,updates:{onlinePaymentEnabled:true}})});assert.equal(reopen.status,400);assert.match((await reopen.json()).error,/uploads are disabled/);
  const forgedProof=await request('commands',{action:'createCustomerBooking',data:{...bookingInput,depositReceiptUrl:'/api/receipts/'+randomUUID()},requestId:randomUUID()});assert.equal(forgedProof.status,400);
  const deposit=await request('commands',{action:'verifyDeposit',id:bookingData.result.id,approved:true,amount:10,requestId:randomUUID()},staffCookie);const depositData=await deposit.json();assert.equal(deposit.status,200,JSON.stringify(depositData));assert.equal(depositData.result.depositPaid,10);assert.equal(depositData.result.finalPaid,25);assert.equal(depositData.result.balanceDue,depositData.result.totalAmount-35);assert.ok(depositData.result.depositReceiptNo);
  google.offline=true;const outage=await mf.dispatchFetch(origin+'/api/bootstrap',{headers:{Cookie:cookie}});assert.equal(outage.status,503);const configOnly=await mf.dispatchFetch(origin+'/api/bootstrap?records=false',{headers:{Cookie:cookie}});assert.equal(configOnly.status,200);google.offline=false;
  const moved=await request('connection',{url:'https://docs.google.com/spreadsheets/d/second-sheet/edit',revision:2,prepare:true},cookie);const movedData=await moved.json();assert.equal(moved.status,200,JSON.stringify(movedData));assert.equal(movedData.bookings.length,0);assert.equal(google.sheets.get('test-sheet').rows['Master Booking'].length,2);
  const sqlTables=(await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(r=>r.name);assert.ok(!sqlTables.includes('bookings'));assert.ok(!sqlTables.includes('customers'));
  const lastBoss=await request('accounts/remove',{id:'boss-master'},cookie);assert.equal(lastBoss.status,400);
  const alteredRetry=await request('commands',{...bookingCommand,data:{...bookingInput,customerName:'Changed request'}});assert.equal(alteredRetry.status,409);
  const staffAccount=(await db.prepare("SELECT * FROM app_accounts WHERE username='staff'").all()).results[0];
  const grant=await request('accounts',{id:staffAccount.id,name:'Staff',username:'staff',role:'Staff',active:true,canManageCredit:true},cookie);assert.equal(grant.status,200,await grant.text());
  const revokedSession=await request('commands',{action:'createCustomer',data:{name:'Other',contact:'0198765432'},requestId:randomUUID()},staffCookie);assert.equal(revokedSession.status,401);
  const newlySigned=await request('login',{username:'staff',password:'test-staff-password',portal:'staff'});assert.equal(newlySigned.status,200);const grantedCookie=newlySigned.headers.get('set-cookie');
  const updatedStaff=await mf.dispatchFetch(origin+'/api/bootstrap?records=false',{headers:{Cookie:grantedCookie}});assert.equal((await updatedStaff.json()).account.canManageCredit,true);
  const logout=await request('logout',{},cookie);assert.equal(logout.status,200);
  const after=await mf.dispatchFetch(origin+'/api/bootstrap?records=false',{headers:{Cookie:cookie}});assert.equal((await after.json()).account,null);
 }finally{await mf.dispose();fs.rmSync(output,{recursive:true,force:true});}
});
