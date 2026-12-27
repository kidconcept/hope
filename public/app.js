'use strict';
const byId = id => document.getElementById(id);
const appKey = 'dsjmyug89pkmker';
const redirect = location.origin + '/';
const session = sessionStorage;
const player = byId('player');
const connect = byId('connect');
const media = byId('media'), sound = byId('sound');
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const norm = str => str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const duration = seconds => Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');
let active, display, token, currentPreview, objectUrl;
function signOut() {
  session.removeItem('hope-session');
  session.removeItem('hope-login');
  location.replace(location.pathname);
}
function promptLogin(message) {
  byId('notice').textContent = message;
  connect.hidden = false;
  connect.disabled = false;
}
connect.onclick = async () => {
  connect.disabled = true;
  const state = random(), verifier = random();
  const code_challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  session.setItem('hope-login',JSON.stringify({state, verifier, back:location.pathname+location.hash}));
  const params = new URLSearchParams({client_id:appKey,redirect_uri:redirect,response_type:'code',
    code_challenge,code_challenge_method:'S256',state,scope:'files.content.read files.metadata.read',token_access_type:'online'});
  location.assign('https://www.dropbox.com/oauth2/authorize?'+params);
};
async function login() {
  const query = new URLSearchParams(location.search);
  if (query.has('code') || query.has('error')) {
    const req = JSON.parse(session.getItem('hope-login') || 'null');
    session.removeItem('hope-login');
    history.replaceState(null,'','/');
    if (!req || !req.state || query.get('state')!==req.state || !query.has('code')) {
      return promptLogin('Sign-in was interrupted. Please start again in this tab.');
    }
    const response = await fetch('https://api.dropboxapi.com/oauth2/token',{method:'POST',
      body:new URLSearchParams({client_id:appKey,code:query.get('code'),grant_type:'authorization_code',
        redirect_uri:redirect,code_verifier:req.verifier})});
    if (!response.ok) return promptLogin('Dropbox could not complete sign-in. Please try again.');
    const data = await response.json();
    session.setItem('hope-session',JSON.stringify({token:data.access_token, until:Date.now()+1000*data.expires_in}));
    if (/^\/(?:(?:gallery|interviews|scripts?)\/?)?(?:#(?:interview_\d+(?::\d+)?|script_\d+))?$/.test(req.back)) history.replaceState(null,'',req.back);
  }
  const auth = JSON.parse(session.getItem('hope-session') || 'null');
  if (!auth || !auth.token || !(auth.until>Date.now())) return promptLogin('Private access for the production team.');
  token = auth.token;
  setTimeout(signOut, Math.min(2147483647,auth.until-Date.now()));
  const [res, files] = await Promise.all([download('/clips.json'), availableFiles().catch(()=>null)]);
  if (res.status===401) return signOut();
  if (res.status===409) {
    session.removeItem('hope-session');
    return promptLogin('This Dropbox account has no Hope collection. Sign in with the account that holds the interviews.');
  }
  if (!res.ok) throw new Error('Collection unavailable');
  display = await res.json();
  if (!display?.script?.sequence?.length) throw new Error('Invalid collection');
  if (files) {
    for (const [clip,p] of Object.entries(display.previews)) p.video = files.has(clip+'.mp4');
  }
  build(files);
}
// Only finished uploads appear in the private app folder. Retain the existing
// audio previews until each interview has its own MP4.
async function availableFiles() {
  const files = new Set();
  let cursor;
  do {
    const r = await fetch('https://api.dropboxapi.com/2/files/list_folder'+(cursor?'/continue':''),{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify(cursor?{cursor}:{path:''})
    });
    if (!r.ok) return null;
    const page = await r.json();
    for (const file of page.entries) {
      if (file['.tag']==='file' && file.size>0) files.add(file.name);
    }
    cursor = page.has_more && page.cursor;
  } while (cursor);
  return files;
}
async function download(path) {
  return fetch('https://content.dropboxapi.com/2/files/download',{method:'POST',cache:'no-store',
    headers:{Authorization:'Bearer '+token,'Dropbox-API-Arg':JSON.stringify({path})}});
}
function clipName(clip) {
  const source = display.script.sources[clip];
  return source.names.join(', ')+(source.probable?' (probable)':'');
}
const number = clip => 'Interview '+clip.split('_')[1];
const preview = clip => display.previews[clip];
const interviewPath = clip => '/interviews#'+clip;
const picture = clip => 'data:image/jpeg;base64,'+preview(clip).jpg;

// Each private script_NN.json contains a title and an ordered sequence of
// {clip, startWord, endWord} ranges. A clip may appear as often as needed.
async function showVersion(id) {
  const status = byId('scriptStatus'), output = byId('documentary');
  output.replaceChildren();
  status.textContent = 'Opening script…';
  try {
    const res = await download('/'+id+'.json');
    if (res.status===401) return signOut();
    if (!res.ok) throw new Error();
    const version = await res.json();
    if (byId('versions').value!==id) return;
    output.append(renderDocumentary(version,display.transcripts));
    status.textContent = '';
  } catch {
    if (byId('versions').value===id) status.textContent = 'Could not open this script version. Try reloading the page.';
  }
}

function build(files) {
  const {script,transcripts} = display;
  const versions = byId('versions');
  const ids = [...(files || [])].filter(name=>/^script_\d+\.json$/.test(name))
    .map(name=>name.slice(0,-5)).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
  for (const id of ids) versions.add(new Option('Version '+Number(id.slice(7)),id));
  versions.hidden = !ids.length;
  byId('emptyScripts').hidden = !files || !!ids.length;
  if (!files) byId('scriptStatus').textContent = 'Could not load script versions. Reload the page to try again.';
  versions.onchange = () => {
    history.pushState(null,'','/scripts#'+versions.value);
    route();
  };
  const show = renderScript(script,transcripts,(clip,word)=>{
    byId('listen').textContent = preview(clip).video ? 'Watch' : 'Listen';
    byId('listen').onclick = () => playClip(clip);
    history.replaceState(null,'',interviewPath(clip)+(word==null?'':':'+word));
  });
  const items = [];
  for (const {clip} of script.sequence) {
    const p = preview(clip), source = script.sources[clip];
    const card = byId('card').content.firstElementChild.cloneNode(true);
    const button = card.querySelector('.photo');
    button.setAttribute('aria-label','Play '+clipName(clip));
    button.onclick = () => playClip(clip);
    card.querySelector('img').src = picture(clip);
    card.querySelector('.kind use').setAttribute('href',p.video?'#play':'#audio');
    card.querySelector('.kind span').textContent = p.video ? 'Video' : 'Audio';
    card.querySelector('.duration').textContent = duration(p.seconds);
    card.querySelector('.seq').textContent = number(clip);
    card.querySelector('h2').textContent = clipName(clip);
    card.querySelector('.note').textContent = p.note;
    card.querySelector('.read').href = interviewPath(clip);
    const text = norm([number(clip),source.media,clipName(clip),p.note,...transcripts[clip].map(t=>t.text)].join(' '));
    items.push({card,text});
    byId('cards').append(card);
  }
  byId('total').textContent = items.length;
  byId('find').oninput = e=>{
    const q = norm(e.target.value.trim());
    let n = 0;
    for (const {card,text} of items) {
      card.hidden = !text.includes(q);
      if (!card.hidden) n++;
    }
    byId('filterState').textContent = !q ? '' : n ? n+' of '+items.length+' interviews' : 'No matching interviews.';
  };
  function route() {
    if (player.open) player.close();
    if (byId('index').classList.contains('open')) byId('shut').click();
    const [chosen,word] = location.hash.slice(1).split(':');
    const pos = script.sequence.findIndex(p=>p.clip===chosen);
    // Existing /script#interview_NN bookmarks still open the individual transcript.
    const reading = pos>=0;
    const scripts = !reading && /^\/scripts?\/?$/.test(location.pathname);
    byId('gallery').hidden=reading || scripts;
    byId('reader').hidden=!reading;
    byId('scripts').hidden=!scripts;
    byId('galleryLink').removeAttribute('aria-current');
    byId('scriptLink').removeAttribute('aria-current');
    byId(scripts?'scriptLink':'galleryLink').setAttribute('aria-current','page');
    document.title = (scripts?'Scripts':'Interviews')+' · '+script.title;
    if (reading) show(pos,false,/^\d+$/.test(word)?Number(word):undefined);
    if (scripts && ids.length) {
      versions.value = ids.includes(chosen) ? chosen : ids[0];
      showVersion(versions.value);
    }
    window.scrollTo(0,0);
  }
  document.addEventListener('click',e=>{
    const a=e.target.closest('a[href]');
    if (!a || a.origin!==location.origin || e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    history.pushState(null,'',a.href);
    route();
  });
  window.onpopstate=route;
  byId('gate').hidden=true;
  byId('workspace').hidden=false;
  byId('logout').onclick=signOut;
  route();
}
function subtitles(clip) {
  const result=[];
  for (const cue of display.transcripts[clip]) {
    let batch = [];
    for (const t of cue.timestamps) {
      batch.push(t);
      if (batch.length===9 || t===cue.timestamps.at(-1) || t[2]-batch[0][1]>4) {
        const start=batch[0][1],end=Math.max(start+.18,t[2]);
        result.push({start,end,text:batch.map(w=>w[0]).join(' ')});
        batch = [];
      }
    }
  }
  return result;
}
function clearPlayer() {
  currentPreview = null;
  if (active) {
    active.pause();
    active.ontimeupdate = active.onerror = active.onloadedmetadata = null;
    active.removeAttribute('src');
    active.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    active = null;
  }
  byId('caption').textContent='';
  byId('still').removeAttribute('src');
}
byId('close').onclick=()=>player.close();
player.onclose=clearPlayer;
async function playClip(clip) {
  const p=preview(clip), source=display.script.sources[clip];
  const turn = currentPreview = {};
  const el = active = p.video ? media : sound;
  const caption=byId('caption'), still=byId('still'), message=byId('message');
  byId('clipNumber').textContent = number(clip)+'  ·  '+duration(p.seconds);
  byId('clipName').textContent = clipName(clip);
  byId('meta').textContent = [p.note, p.credit && 'Camera by '+p.credit].filter(Boolean).join(' · ');
  byId('jump').href=interviewPath(clip);
  byId('source').textContent = source.media.split('/').pop();
  media.hidden=!p.video;
  sound.hidden=still.hidden=caption.hidden=p.video;
  if (p.video) media.poster=picture(clip);
  else still.src=picture(clip);
  const cues=subtitles(clip);
  if (p.video) {
    const track=media.textTracks[0] || media.addTextTrack('captions','Transcript');
    track.mode='showing';
    for (const cue of Array.from(track.cues)) track.removeCue(cue);
    for (const c of cues) track.addCue(new VTTCue(c.start,c.end,c.text.replaceAll('<','&lt;')));
  } else {
    sound.ontimeupdate=()=>{
      const t=sound.currentTime;
      caption.textContent=cues.find(c=>c.start<=t && c.end>t)?.text||'';
    };
  }
  message.textContent='Loading preview…';
  player.showModal();
  try {
    if (!/^interview_\d+$/.test(clip)) throw new Error();
    const path='/'+clip+(p.video?'.mp4':'.m4a');
    if (p.video) {
      const response=await fetch('https://api.dropboxapi.com/2/files/get_temporary_link',{method:'POST',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({path})});
      if (response.status===401) return signOut();
      if (!response.ok) throw new Error();
      const {link}=await response.json();
      if (turn!==currentPreview) return;
      if (!/^https:\/\/[a-z0-9.-]+\.dropboxusercontent\.com\//i.test(link)) throw new Error();
      el.src=link;
    } else {
      const r=await download(path);
      if (r.status===401) return signOut();
      if (!r.ok) throw new Error();
      const blob = await r.blob();
      if (turn!==currentPreview) return;
      el.src=objectUrl=URL.createObjectURL(new Blob([blob],{type:'audio/mp4'}));
    }
    message.textContent='';
    el.onerror=()=>{message.textContent='Playback unavailable. Close this preview and try again.';};
    try { await el.play(); } catch(e) { if (e.name!=='NotAllowedError' && currentPreview===turn) throw e; }
  } catch(e) {
    if (turn===currentPreview) message.textContent='Preview unavailable. You can still open the transcript.';
  }
}
window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
login().catch(()=>{promptLogin('Could not open the collection. Check your connection and sign in again.');});
