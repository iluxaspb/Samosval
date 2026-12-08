(function(root){
'use strict';
// ─── Восьмибитная музыка и звуки в духе NES/Mario ─────────────────────────
// Всё синтезируется через Web Audio: ни одного внешнего файла. Поэтому звук
// одинаково работает на компьютере и в установленном приложении (PWA/APK),
// ничего не нужно скачивать и кэшировать, и не тянется чужая лицензия.
//
// Голоса — как у NES: пульс-волна с короткой скважностью (ведущая мелодия),
// треугольник (бас), шум (удары и тарелки). Музыка и звуки идут по разным
// шинам, чтобы их можно было гасить и приглушать независимо.
const TRACK_KEYS=Object.freeze(['overworld','dino','slot','menu']);
const T={};  // ноты/шаги дорожек
let ctx=null,master=null,sfxBus=null,musicBus=null,pulse25=null,pulse12=null;
let soundOn=true,musicOn=true,musicVol=.5,sfxVol=.8;
let trackName='',timer=0,step=0,nextTime=0;
let ducked=false;

function supported(){return typeof root.AudioContext!=='undefined'||typeof root.webkitAudioContext!=='undefined';}
function ensure(){
 if(ctx)return ctx;
 if(!supported())return null;
 const Ctor=root.AudioContext||root.webkitAudioContext;
 try{ctx=new Ctor();}catch(e){return null;}
 master=ctx.createGain();master.gain.value=.85;master.connect(ctx.destination);
 sfxBus=ctx.createGain();sfxBus.gain.value=soundOn?sfxVol:0;sfxBus.connect(master);
 musicBus=ctx.createGain();musicBus.gain.value=musicOn?musicVol:0;musicBus.connect(master);
 // Пульс-волны NES: 25% и 12,5% скважности — узнаваемый «жестяной» тембр.
 const wave=duty=>{const n=32,re=new Float32Array(n),im=new Float32Array(n);
  for(let k=1;k<n;k++)im[k]=(2/(k*Math.PI))*Math.sin(k*Math.PI*duty);
  return ctx.createPeriodicWave(re,im);};
 pulse25=wave(.25);pulse12=wave(.125);
 return ctx;
}
const NOTE=/^([A-G])(#|b)?(-?\d)$/;
const SEMI={C:0,D:2,E:4,F:5,G:7,A:9,B:11};
function hz(name){
 const m=NOTE.exec(name);if(!m)return 0;
 const n=SEMI[m[1]]+(m[2]==='#'?1:m[2]==='b'?-1:0)+(Number(m[3])+1)*12;
 return 440*Math.pow(2,(n-69)/12);
}
function env(g,t,peak,dur,attack){
 g.gain.setValueAtTime(.0001,t);
 g.gain.linearRampToValueAtTime(Math.max(.0002,peak),t+(attack||.005));
 g.gain.exponentialRampToValueAtTime(.0001,t+Math.max(.02,dur));
}
function pulse(f,t,dur,peak,opt){
 opt=opt||{};
 const o=ctx.createOscillator(),g=ctx.createGain();
 if(opt.type==='triangle')o.type='triangle';else o.setPeriodicWave(opt.duty===12?pulse12:pulse25);
 o.frequency.setValueAtTime(f,t);
 if(opt.to)o.frequency.exponentialRampToValueAtTime(Math.max(30,opt.to),t+dur);
 env(g,t,peak,dur,opt.attack);
 o.connect(g);g.connect(opt.bus||sfxBus);o.start(t);o.stop(t+dur+.03);
 o.onended=()=>{try{o.disconnect();g.disconnect();}catch(e){}};
}
function noise(t,dur,opt){
 opt=opt||{};
 const len=Math.max(1,Math.floor(ctx.sampleRate*dur));
 const buf=ctx.createBuffer(1,len,ctx.sampleRate),data=buf.getChannelData(0);
 for(let i=0;i<len;i++)data[i]=(Math.random()*2-1)*(1-i/len);
 const src=ctx.createBufferSource(),g=ctx.createGain();
 const f=ctx.createBiquadFilter();f.type='highpass';f.frequency.value=opt.hp||1200;
 src.buffer=buf;src.connect(f);f.connect(g);g.connect(opt.bus||sfxBus);
 env(g,t,opt.peak||.08,dur);
 src.start(t);src.stop(t+dur+.02);
 src.onended=()=>{try{src.disconnect();f.disconnect();g.disconnect();}catch(e){}};
}
// ── Звуки ─────────────────────────────────────────────────────────────────
// Мелодии короткие и узнаваемые: монетка, прыжок, удар по кирпичу, топот по
// врагу, трубa, жизнь, флажок, конец уровня, проигрыш. Все намеренно в духе
// Super Mario Bros.
const SOUNDS={
 click(t){pulse(hz('E6'),t,.03,.1,{duty:12,to:hz('B5')});},
 coin(t){pulse(hz('B5'),t,.075,.16);pulse(hz('E6'),t+.075,.34,.16);},
 jump(t){pulse(400,t,.12,.18,{to:900});},
 jumpRun(t){pulse(330,t,.16,.18,{to:1000,duty:12});},
 land(t){noise(t,.04,{peak:.1,hp:300});pulse(160,t,.06,.12,{to:90,type:'triangle'});},
 block(t){pulse(215,t,.09,.18,{to:110,duty:12});},
 break(t){noise(t,.18,{peak:.2,hp:500});pulse(900,t,.16,.12,{to:180,duty:12});},
 stomp(t){noise(t,.1,{peak:.18,hp:350});pulse(300,t,.1,.16,{to:70});},
 kick(t){pulse(480,t,.06,.12,{to:300,duty:12});},
 powerup(t){['C5','E5','G5','C6','E6','G6'].forEach((n,i)=>pulse(hz(n),t+i*.05,.06,.14));},
 pipe(t){pulse(820,t,.28,.16,{to:180,duty:12});},
 oneup(t){['E5','G5','E6','C6','D6','G6'].forEach((n,i)=>pulse(hz(n),t+i*.09,.1,.14));},
 checkpoint(t){['C6','E6','G6'].forEach((n,i)=>pulse(hz(n),t+i*.07,.1,.13));},
 pause(t){pulse(hz('E6'),t,.08,.12);pulse(hz('C6'),t+.09,.14,.12);},
 score(t){pulse(hz('E6'),t,.06,.12);pulse(hz('G6'),t+.06,.09,.12);},
 hurt(t){pulse(hz('A5'),t,.2,.16,{to:hz('E4'),duty:12});noise(t,.25,{peak:.16,hp:250});},
 hornHit(t){[392,330,262,196].forEach((n,i)=>pulse(n,t+i*.11,.1,.16,{duty:12}));noise(t+.45,.22,{peak:.16,hp:150});},
 death(t){['B5','F5','F5','E5','D5','C5'].forEach((n,i)=>pulse(hz(n),t+i*.09,.1,.15,{duty:12}));noise(t+.55,.2,{peak:.1,hp:200});},
 clear(t){
  ['G4','C5','E5','G5','C6','E6','G6'].forEach((n,i)=>pulse(hz(n),t+i*.085,.12,.16));
  pulse(hz('C6'),t+.68,.5,.13);pulse(hz('E6'),t+.68,.5,.11);pulse(hz('G6'),t+.68,.5,.11);
 },
 finish(t){['C5','E5','G5','C6'].forEach((n,i)=>pulse(hz(n),t+i*.09,.14,.14));},
 gameover(t){['C5','G4','E4','A4','B4','A4','Ab4','Bb4','Ab4','G4'].forEach((n,i)=>pulse(hz(n),t+i*.16,.15,.15,{duty:12}));},
 // Автомат — тот же восьмибитный тембр: рычаг, трещотка барабана, остановка.
 lever(t){for(let i=0;i<3;i++){noise(t+i*.055,.04,{peak:.1,hp:1200});pulse(150-i*10,t+i*.055,.03,.1,{type:'triangle'});}pulse(90,t+.2,.14,.16,{to:55,type:'triangle'});},
 spin(t){noise(t,.03,{peak:.05,hp:2400});pulse(2400,t,.02,.06,{duty:12});},
 reelstop(t){noise(t,.05,{peak:.12,hp:300});pulse(150,t,.1,.16,{to:90,type:'triangle'});},
 win(t){['C5','E5','G5','C6'].forEach((n,i)=>pulse(hz(n),t+i*.1,.2,.13));},
 jackpot(t){
  for(let i=0;i<8;i++)pulse(i%2?hz('D6'):hz('G5'),t+i*.13,.12,.12);
  ['C5','E5','G5','C6','E6','G6'].forEach((n,i)=>pulse(hz(n),t+1.05+i*.09,.2,.15,{duty:12}));
  for(let i=0;i<10;i++)SOUNDS.coin(t+1.6+i*.08);
 }
};
// ── Музыка ────────────────────────────────────────────────────────────────
// Ступени дорожки — такт по восьмым. «.» — пауза, «-» — держать прошлую ноту.
const TRACKS={
 // Основная тема уровня: узнаваемый марш, бас — корни по тактам.
 overworld:{bpm:200,leadDuty:25,leadPeak:.05,bassPeak:.09,
  lead:['E5 E5 . E5 . C5 E5 . G5 . . . G4 . . .',
        'C5 . . G4 . . E4 . . A4 . B4 . Bb4 A4 .',
        'G4 E5 G5 A5 . F5 G5 . E5 . C5 D5 B4 . . .',
        'C5 . . G4 . . E4 . . A4 . B4 . Bb4 A4 .',
        '. . G5 F#5 F5 D#5 . E5 . C5 . . . . . .',
        'G5 . G5 F#5 F5 D#5 . E5 . C6 . . . . . .',
        'G5 . G5 F#5 F5 D#5 . E5 . G#4 A4 C5 . A4 C5 D5',
        'G5 E5 F5 F#5 G5 . . . . . . . . . . .'],
  bass:['C3 . C3 . G2 . G2 . C3 . C3 . G2 . G2 .',
        'A2 . A2 . E2 . E2 . A2 . B2 . Bb2 . B2 .',
        'C3 . C3 . F2 . F2 . C3 . D3 . B2 . B2 .',
        'A2 . A2 . E2 . E2 . A2 . B2 . Bb2 . B2 .',
        'C3 . G2 . C3 . G2 . G#2 . G#2 . A2 . A2 .',
        'C3 . G2 . C3 . G2 . C3 . C3 . C3 . C3 .',
        'C3 . G2 . C3 . G2 . C3 . G2 . C3 . C3 .',
        'C3 . G2 . C3 . G2 . C3 . C3 . . . . .']},
 // Дино: быстрый бег, короткие фразы и ровный бас.
 dino:{bpm:224,leadDuty:12,leadPeak:.045,bassPeak:.08,
  lead:['A4 . C5 . E5 . D5 . C5 . A4 . G4 . E4 .',
        'A4 . C5 . E5 . G5 . E5 . D5 . C5 . B4 .',
        'A4 . C5 . E5 . D5 . C5 . A4 . G4 . E4 .',
        'F4 . A4 . C5 . B4 . A4 . G4 . E4 . . .'],
  bass:['A2 A2 A2 A2 E2 E2 E2 E2 F2 F2 F2 F2 G2 G2 G2 G2',
        'A2 A2 A2 A2 E2 E2 E2 E2 F2 F2 F2 F2 G2 G2 G2 G2',
        'A2 A2 A2 A2 E2 E2 E2 E2 F2 F2 F2 F2 G2 G2 G2 G2',
        'F2 F2 F2 F2 C2 C2 C2 C2 G2 G2 G2 G2 E2 E2 E2 E2']},
 // Автомат: неторопливый джаз-мотив.
 slot:{bpm:132,leadDuty:25,leadPeak:.04,bassPeak:.07,
  lead:['C5 . E5 . G5 . E5 . A4 . C5 . E5 . D5 .',
        'F5 . E5 . D5 . C5 . A4 . C5 . D5 . E5 .',
        'C5 . E5 . G5 . B5 . A5 . G5 . E5 . D5 .',
        'C5 . A4 . G4 . E4 . F4 . G4 . A4 . B4 .'],
  bass:['F2 . F2 . C2 . C2 . F2 . F2 . G2 . G2 .',
        'F2 . F2 . C2 . C2 . D2 . D2 . G2 . G2 .',
        'C2 . C2 . G2 . G2 . A2 . A2 . D2 . D2 .',
        'F2 . F2 . G2 . G2 . C2 . C2 . C2 . C2 .']},
 // Меню: тихая спокойная тема.
 menu:{bpm:120,leadDuty:12,leadPeak:.035,bassPeak:.05,leadTri:true,
  lead:['G4 . C5 . E5 . D5 . C5 . G4 . A4 . B4 .',
        'C5 . E5 . G5 . E5 . D5 . C5 . A4 . G4 .',
        'A4 . C5 . E5 . D5 . C5 . G4 . E4 . D4 .',
        'C4 . E4 . G4 . A4 . G4 . E4 . C4 . . .'],
  bass:['C3 . C3 . G2 . G2 . A2 . A2 . G2 . G2 .',
        'C3 . C3 . F2 . F2 . G2 . G2 . C3 . C3 .',
        'A2 . A2 . E2 . E2 . F2 . F2 . G2 . G2 .',
        'C3 . C3 . G2 . G2 . C3 . C3 . C3 . C3 .']}
};
// Разбор строк в шаги: «-» продолжает прошлую ноту, «.» — пустой шаг.
// Нота получает длину до следующей ноты (в шагах), чтобы «-» реально тянул звук.
function parse(text){
 const flat=[];
 for(const line of text)for(const tok of line.trim().split(/\s+/))flat.push(tok);
 return flat.map((tok,i)=>{
  if(tok==='.'||tok==='-')return null;
  let len=1;
  while(flat[i+len]==='-'&&len<4)len++;
  return {f:hz(tok),len};
 });
}
function prepare(){
 for(const key of TRACK_KEYS){
  const tr=TRACKS[key];
  tr.leadHz=parse(tr.lead);tr.bassHz=parse(tr.bass);
  tr.len=Math.max(tr.leadHz.length,tr.bassHz.length);
  tr.stepLen=60/tr.bpm/2;
 }
}
prepare();
function scheduleStep(i,t){
 const tr=TRACKS[trackName];if(!tr)return;
 const lead=tr.leadHz[i%tr.leadHz.length];
 if(lead)pulse(lead.f,t,tr.stepLen*(lead.len-.15),tr.leadPeak,{duty:tr.leadDuty,type:tr.leadTri?'triangle':undefined,bus:musicBus,attack:.008});
 const bass=tr.bassHz[i%tr.bassHz.length];
 if(bass)pulse(bass.f,t,tr.stepLen*(bass.len-.1),tr.bassPeak,{type:'triangle',bus:musicBus,attack:.008});
 if(i%2===0)noise(t,.02,{peak:.018,hp:5000,bus:musicBus});
 if(i%8===0)noise(t,.05,{peak:.03,hp:200,bus:musicBus});
 if(i%8===4)noise(t,.06,{peak:.022,hp:1700,bus:musicBus});
}
function tick(){
 if(!ctx||!trackName){timer=0;return;}
 const tr=TRACKS[trackName];
 while(nextTime<ctx.currentTime+.3){
  scheduleStep(step,nextTime);step=(step+1)%tr.len;nextTime+=tr.stepLen;
 }
}
function start(){
 if(timer)clearInterval(timer);
 step=0;nextTime=ctx.currentTime+.05;
 tick();timer=setInterval(tick,60);
}
function stop(){
 if(timer)clearInterval(timer);timer=0;trackName='';
}
function applyMusicGain(){
 if(!musicBus)return;
 const target=musicOn?musicVol*(ducked?.3:1):0;
 musicBus.gain.setTargetAtTime(target,ctx.currentTime,.05);
}
// ── Публичный интерфейс ──────────────────────────────────────────────────
const api={
 supported,
 unlock(){const c=ensure();if(!c)return false;if(c.state==='suspended')c.resume().catch(()=>{});return true;},
 ready(){return !!ctx&&ctx.state==='running';},
 setSound(on){soundOn=!!on;if(sfxBus)sfxBus.gain.setTargetAtTime(soundOn?sfxVol:0,ctx.currentTime,.04);},
 setMusic(on){musicOn=!!on;applyMusicGain();if(!ctx)return;if(!musicOn)stop();},
 setMusicVolume(v){musicVol=Math.max(0,Math.min(1,Number(v)||0));applyMusicGain();},
 setSfxVolume(v){sfxVol=Math.max(0,Math.min(1,Number(v)||0));if(sfxBus)sfxBus.gain.setTargetAtTime(soundOn?sfxVol:0,ctx.currentTime,.04);},
 volumes(){return {music:musicVol,sfx:sfxVol};},
 duck(on){ducked=!!on;if(ctx)applyMusicGain();},
 sfx(name){if(!ctx||!soundOn||ctx.state!=='running')return;const fn=SOUNDS[name]||SOUNDS.click;try{fn(ctx.currentTime+.001);}catch(e){}},
 track:()=>trackName,
 // Дорожка играет, пока её не сменят: повторный вызов той же — ничего не делает.
 play(name){if(!ctx||!musicOn||ctx.state!=='running')return;if(!TRACKS[name]||trackName===name)return;stop();trackName=name;start();},
 stop,
 suspend(){if(ctx&&ctx.state==='running')ctx.suspend().catch(()=>{});},
 resume(){if(ctx){ctx.resume().catch(()=>{});if(trackName)start();}},
 state(){return {ready:api.ready(),track:trackName,sound:soundOn,music:musicOn,musicVol,sfxVol};}
};
root.RoadArcadeSound=api;
})(window);
