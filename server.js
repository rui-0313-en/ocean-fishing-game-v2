const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const server = http.createServer((req, res) => {
  let pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  if (pathname === '/') pathname = '/index.html';
  const file = path.join(PUBLIC, pathname);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file);
    const types = { '.html':'text/html; charset=utf-8', '.css':'text/css', '.js':'text/javascript; charset=utf-8' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' }); res.end(data);
  });
});
const wss = new WebSocketServer({ server });
const rooms = new Map();

// 工具機率依序為小型／中型／大型魚；污染為每次使用立即扣分。
const TOOL_CONFIG = {
  hand: { name:'徒手', uses:Infinity, cap:1, penalty:0, rates:[0.10,0.05,0.02] },
  rod:  { name:'釣竿', uses:10, cap:1, penalty:5, rates:[0.30,0.60,0.80] },
  net:  { name:'手抄網', uses:10, cap:3, penalty:10, rates:[0.90,0.60,0.20] },
  gill: { name:'刺網', uses:5, cap:5, penalty:20, rates:[0.70,0.80,0.70] },
  trawl:{ name:'拖網', uses:3, cap:8, penalty:30, rates:[0.80,0.90,0.90] }
};
const FISH_POINTS = [5,10,15];
const FISH_NAMES = ['小型魚','中型魚','大型魚'];
const SCHOOL_TYPES = {
  small:  { label:'小型魚群', min:6, max:10, weights:[70,25,5], color:'#62c5ff' },
  medium: { label:'中型魚群', min:8, max:12, weights:[35,45,20], color:'#ffd166' },
  large:  { label:'大型魚群', min:10, max:15, weights:[20,35,45], color:'#ff8f70' }
};
const rand = (a,b) => Math.floor(Math.random()*(b-a+1))+a;
const pickWeighted = entries => { let n=Math.random()*entries.reduce((s,e)=>s+e[1],0); for(const [v,w] of entries){n-=w;if(n<0)return v;} return entries[entries.length-1][0]; };
function makeSchool(forcedType=null) {
  const type = forcedType || pickWeighted([['small',35],['medium',40],['large',25]]);
  const cfg = SCHOOL_TYPES[type], total = rand(cfg.min,cfg.max);
  const fish = [0,0,0];
  for(let i=0;i<total;i++) fish[pickWeighted([[0,cfg.weights[0]],[1,cfg.weights[1]],[2,cfg.weights[2]]])]++;
  return { id:crypto.randomUUID(), type, x:rand(8,92), y:rand(12,88), dx:(Math.random()-.5)*0.035, dy:(Math.random()-.5)*0.035, fish };
}
function newTeam(id) {
  return { id, name:`${id}組`, score:0, catchScore:0, pollution:0,
    tools:Object.fromEntries(Object.entries(TOOL_CONFIG).map(([k,v])=>[k,v.uses])),
    toolUses:Object.fromEntries(Object.keys(TOOL_CONFIG).map(k=>[k,0])),
    fishCaught:[0,0,0], catches:[] };
}
function createRoom(ws) {
  let code; do { code=String(rand(100000,999999)); } while(rooms.has(code));
  const room={code,teacher:ws,clients:new Set([ws]),teams:Array.from({length:6},(_,i)=>newTeam(i+1)),schools:[],status:'lobby',remaining:120,startedAt:null,spawnTimer:null,tick:null};
  for(let i=0;i<3;i++) room.schools.push(makeSchool('small'));
  for(let i=0;i<3;i++) room.schools.push(makeSchool('medium'));
  for(let i=0;i<2;i++) room.schools.push(makeSchool('large'));
  rooms.set(code,room); ws.room=code; ws.role='teacher'; send(ws,{type:'created',code}); broadcast(room); return room;
}
function send(ws,obj){ if(ws.readyState===1) ws.send(JSON.stringify(obj)); }
function publicState(room) {
  return {type:'state',code:room.code,status:room.status,remaining:room.remaining,
    schools:room.schools.map(s=>{const n=s.fish.reduce((a,b)=>a+b,0);return {id:s.id,type:s.type,x:s.x,y:s.y,density:n>=8?'high':n>=4?'medium':'low'};}),
    teams:room.teams.map(t=>({id:t.id,name:t.name,score:t.score,catchScore:t.catchScore,pollution:t.pollution,online:[...room.clients].some(c=>c.role==='player'&&c.teamId===t.id&&c.readyState===1)}))};
}
function broadcast(room){ const state=publicState(room); for(const c of room.clients) send(c,state); }
function privateState(room,ws){ if(ws.role!=='player')return; const t=room.teams[ws.teamId-1]; send(ws,{type:'private',team:{id:t.id,name:t.name,tools:{...t.tools,hand:'∞'},catches:t.catches.slice(-12)}}); }
function sendPrivateAll(room){for(const c of room.clients)privateState(room,c);}
function teamReport(t) {
  return {id:t.id,name:t.name,score:t.score,catchScore:t.catchScore,pollution:t.pollution,
    totalCaught:t.fishCaught.reduce((a,b)=>a+b,0),fishCaught:t.fishCaught,
    toolUses:t.toolUses,toolRemaining:t.tools,catches:t.catches.length};
}
function stopRoom(room){
  room.status='finished'; room.remaining=0; clearInterval(room.tick); clearTimeout(room.spawnTimer); broadcast(room);
  const results=room.teams.map(teamReport).sort((a,b)=>b.score-a.score);
  for(const c of room.clients){
    if(c.role==='teacher') send(c,{type:'finished',results,teacher:true});
    else send(c,{type:'finished',results:results.map(({id,name,score,catchScore,pollution,totalCaught})=>({id,name,score,catchScore,pollution,totalCaught})),teacher:false,myReport:teamReport(room.teams[c.teamId-1])});
  }
}
function scheduleSpawn(room){
  if(room.status!=='running')return;
  room.spawnTimer=setTimeout(()=>{
    if(room.status!=='running')return;
    for(let i=0;i<5 && room.schools.length<15;i++) room.schools.push(makeSchool());
    broadcast(room); scheduleSpawn(room);
  },5000);
}
function startRoom(room){
  if(room.status!=='lobby')return;
  room.status='running'; room.remaining=120; room.startedAt=Date.now(); broadcast(room); scheduleSpawn(room);
  room.tick=setInterval(()=>{
    if(room.status!=='running')return;
    room.remaining=Math.max(0,120-Math.floor((Date.now()-room.startedAt)/1000));
    for(const s of room.schools){ s.x+=s.dx; s.y+=s.dy; if(s.x<4||s.x>96)s.dx*=-1; if(s.y<7||s.y>93)s.dy*=-1; s.x=Math.max(4,Math.min(96,s.x)); s.y=Math.max(7,Math.min(93,s.y)); if(Math.random()<0.012){s.dx=(Math.random()-.5)*0.035;s.dy=(Math.random()-.5)*0.035;} }
    broadcast(room); if(room.remaining<=0)stopRoom(room);
  },250);
}
function capture(room,ws,msg){
  if(room.status!=='running'||ws.role!=='player')return;
  const team=room.teams[ws.teamId-1], tool=TOOL_CONFIG[msg.tool];
  if(!tool || (tool.uses!==Infinity && team.tools[msg.tool]<=0))return send(ws,{type:'notice',message:'這項漁具已經沒有使用次數。'});
  const school=room.schools.find(s=>s.id===msg.schoolId);
  if(!school)return send(ws,{type:'notice',message:'這群魚已經被捕完或離開了。'});
  if(tool.uses!==Infinity) team.tools[msg.tool]--;
  team.toolUses[msg.tool]++;
  team.pollution+=tool.penalty;
  const available=school.fish.reduce((a,b)=>a+b,0), attempts=Math.min(tool.cap,available);
  let caught=[0,0,0], success=0;
  const untried=school.fish.slice();
  for(let i=0;i<attempts;i++){
    const total=untried.reduce((a,b)=>a+b,0); if(!total)break;
    const r=rand(1,total); let idx=0,acc=untried[0]; while(r>acc&&idx<2){idx++;acc+=untried[idx];}
    untried[idx]--;
    if(Math.random()<tool.rates[idx]){caught[idx]++;success++;school.fish[idx]--;}
  }
  const points=caught.reduce((sum,n,i)=>sum+n*FISH_POINTS[i],0);
  caught.forEach((n,i)=>team.fishCaught[i]+=n);
  team.catchScore+=points; team.score=team.catchScore-team.pollution;
  const detail={time:Date.now(),tool:tool.name,toolId:msg.tool,success,caught,points,penalty:tool.penalty,net:points-tool.penalty};
  team.catches.push(detail);
  if(school.fish.reduce((a,b)=>a+b,0)===0) room.schools=room.schools.filter(s=>s.id!==school.id);
  for(const c of room.clients) send(c,{type:'event',teamId:team.id,teamName:team.name,success:success>0});
  send(ws,{type:'captureResult',detail}); broadcast(room); sendPrivateAll(room);
}
wss.on('connection',ws=>{
  ws.on('message',raw=>{
    let m; try{m=JSON.parse(raw);}catch{return;}
    if(m.type==='create'){createRoom(ws);return;}
    if(m.type==='join'){
      const room=rooms.get(String(m.code||'')); if(!room)return send(ws,{type:'error',message:'找不到這個房間，請確認房間代碼。'});
      if(room.status!=='lobby')return send(ws,{type:'error',message:'遊戲已經開始，無法加入。'});
      const id=Number(m.teamId); if(id<1||id>6)return send(ws,{type:'error',message:'請選擇第 1 至第 6 組。'});
      const occupied=[...room.clients].some(c=>c!==ws&&c.role==='player'&&c.teamId===id&&c.readyState===1);
      if(occupied)return send(ws,{type:'error',message:'這個組別已經有人加入。'});
      ws.room=room.code;ws.role='player';ws.teamId=id;room.clients.add(ws);room.teams[id-1].name=(m.teamName||`${id}組`).slice(0,16);send(ws,{type:'joined',teamId:id});broadcast(room);privateState(room,ws);return;
    }
    const room=rooms.get(ws.room); if(!room)return;
    if(m.type==='start'&&ws.role==='teacher'){startRoom(room);return;}
    if(m.type==='capture'){capture(room,ws,m);return;}
  });
  ws.on('close',()=>{const room=rooms.get(ws.room);if(room){room.clients.delete(ws);broadcast(room);}});
});
server.listen(PORT,'0.0.0.0',()=>console.log(`Ocean Fishing Game running on port ${PORT}`));
