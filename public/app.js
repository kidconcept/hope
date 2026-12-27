'use strict';
const byId = id => document.getElementById(id);
const appKey = 'dsjmyug89pkmker';
const redirect = location.origin + '/';
const session = sessionStorage;
const connect = byId('connect');
const syncLogin = byId('syncLogin');
const media = byId('media'), sound = byId('sound');
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const norm = str => str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const duration = seconds => {
  const two = n=>String(Math.floor(n)%60).padStart(2,'0');
  const minutes = seconds>=3600 ? Math.floor(seconds/3600)+':'+two(seconds/60) : Math.floor(seconds/60);
  return minutes+':'+two(seconds);
};
let active, display, currentPreview, objectUrl, mediaCheck;
let viewer, mediaAuth, renewing;
let videos;
// Keep the owner's original offline library and personal Dropbox connection.
// Members have separate libraries and receive only the requested preview.
const shell = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(()=>true,()=>!!navigator.serviceWorker.controller)
  : Promise.resolve(false);
const stores = ['metadata','scripts','audio'];
let db, signedOut = false, library, audioError = false, saved = new Set();
const scripts = new Map(), pendingAudio = new Map();
let titles = {};
let favorites = new Map(), pendingFavorites = new Map(), sendingFavorites = false;
let favoriteRetry, retryDelay = 2000;
let queue = [], filling = false, downloading = false;

async function openLibrary() {
  try {
    db = await new Promise((resolve,reject)=>{
      const request = indexedDB.open(viewer.role==='owner' ? 'hope' : 'hope-'+viewer.userId,1);
      request.onupgradeneeded = ()=>stores.forEach(name=>request.result.createObjectStore(name));
      request.onsuccess = ()=>resolve(request.result);
      request.onerror = ()=>reject(request.error);
    });
    library = await read('metadata','library');
    if (library) {
      titles = await read('metadata','titles') || {};
      const state = await read('metadata','favorites');
      if (state) ({favorites,pendingFavorites,lastSync=0}=state);
      saved = new Set(await read('audio'));
      downloading = !!(await read('metadata','started'));
      videos = await read('metadata','videos');
      if (library.edits) {
        for (const [id,edit] of library.edits) scripts.set(id,edit);
      } else {
        // Existing phones can still open the previous offline format.
        for (const id of await read('scripts')) scripts.set(id,await read('scripts',id));
      }
    }
  } catch { db = null; }
}
function read(store,key) {
  if (!db) return;
  return new Promise((resolve,reject)=>{
    const table = db.transaction(store).objectStore(store);
    const request = key===undefined ? table.getAllKeys() : table.get(key);
    request.onsuccess = ()=>resolve(request.result);
    request.onerror = ()=>reject(request.error);
  });
}
async function write(store,key,value) {
  if (!db || signedOut) return false;
  try {
    await new Promise((resolve,reject)=>{
      const tx = db.transaction(store,'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = ()=>reject(tx.error);
      tx.objectStore(store).put(value,key);
    });
    return true;
  } catch { return false; }
}
async function clearLibrary() {
  saved.clear();
  scripts.clear();
  titles = {};
  favorites.clear();
  pendingFavorites.clear();
  library = null;
  downloading = false;
  if (!db) return;
  await new Promise((resolve,reject)=>{
    const tx = db.transaction(stores,'readwrite');
    for (const store of stores) tx.objectStore(store).clear();
    tx.oncomplete = resolve;
    tx.onabort = ()=>reject(tx.error);
  });
}
const channel = typeof BroadcastChannel === 'function' && new BroadcastChannel('hope-session');
if (channel) channel.onmessage = event=>{
  if (!viewer || signedOut) return;
  if (event.data.active && event.data.active!==viewer.userId) location.reload();
  if (event.data.signedOut===viewer.userId || event.data==='signout') signOut(false);
};
async function signOut(notify=true) {
  if (signedOut) return;
  const logout=notify && viewer.role==='member' ? requestRuth({type:'hope-logout'}) : null;
  signedOut = true;
  syncDialog.close();
  clearTimeout(favoriteRetry);
  mediaAuth = null;
  clearPlayer();
  byId('nameDialog').close();
  byId('workspace').hidden = true;
  byId('gate').hidden = false;
  session.removeItem('hope-session');
  session.removeItem('hope-login');
  localStorage.removeItem('hope-viewer');
  if (notify && channel) channel.postMessage({signedOut:viewer.userId});
  await logout;
  disconnectRuth();
  try {
    // The initiating tab clears the shared database, including the grant.
    if (notify) await clearLibrary();
    session.setItem('hope-closed','1');
    location.replace(location.pathname);
  } catch {
    byId('notice').textContent = 'Could not remove offline files. Clear site data in your browser.';
  }
}
function expireSession() {
  mediaAuth = null;
  session.removeItem('hope-session');
  // A Dropbox session only controls access to media.
  updateSaved();
}
function setMediaAccess(data) {
  const {account}=mediaAuth;
  const access={token:data.access_token,account,until:Date.now()+1000*data.expires_in};
  Object.assign(mediaAuth,access);
  session.setItem('hope-session',JSON.stringify(access));
}
async function renewMediaAccess(auth) {
  if (!auth.refreshToken) {
    expireSession();
    throw new Error('Dropbox sign-in required');
  }
  auth.token=null;
  session.removeItem('hope-session');
  const response=await fetch('https://api.dropboxapi.com/oauth2/token',{
    method:'POST',cache:'no-store',
    body:new URLSearchParams({client_id:appKey,grant_type:'refresh_token',refresh_token:auth.refreshToken})
  });
  const data=await response.json();
  if (signedOut || mediaAuth!==auth) throw new Error('Dropbox disconnected');
  if (!response.ok || !data.access_token) {
    // A connection failure or rate limit must not discard a valid grant.
    if (data.error==='invalid_grant') {
      expireSession();
      await write('metadata','dropbox',null);
    }
    throw new Error('Could not renew Dropbox access');
  }
  setMediaAccess(data);
}
// Renew on demand so a sleeping phone or a long script can resume at any time.
async function dropboxRequest(url,headers,body) {
  const auth=mediaAuth;
  if (!auth || signedOut || !navigator.onLine) throw new Error('Dropbox unavailable');
  const renew=()=>renewing ??= renewMediaAccess(auth).finally(()=>{renewing=null;});
  const send=()=>{
    if (signedOut || auth!==mediaAuth || !auth.token) throw new Error('Dropbox disconnected');
    return fetch(url,{method:'POST',cache:'no-store',body,headers:{...headers,Authorization:'Bearer '+auth.token}});
  };
  if (!auth.token || auth.until<=Date.now()+(auth.refreshToken?60000:0)) await renew();
  const used=auth.token;
  const response=await send();
  if (response.status!==401 || signedOut || auth!==mediaAuth) return response;
  // A concurrent request may already have replaced the rejected token.
  if (!auth.token || auth.token===used) await renew();
  return send();
}
byId('videoLogin').onclick=byId('scriptLogin').onclick=()=>connect.click();
byId('retryLibrary').onclick=()=>{session.removeItem('hope-closed');location.reload();};

function updateSaved() {
  if (!display) return;
  const label = byId('saved');
  const count = display.script.sequence.filter(p=>saved.has(p.clip)).length;
  const total = display.script.sequence.length;
  if (!db || audioError) label.textContent = 'Offline storage unavailable';
  else if (count===total && canReopen && storedVersion) label.textContent = 'Available offline';
  else if (count===total) label.textContent = 'Audio saved';
  else if (downloading) label.textContent = (filling && mediaAuth && navigator.onLine ? 'Saving ' : 'Saved ')+count+'/'+total;
  else label.textContent = '';
}
let canReopen = false, storedVersion = false;
shell.then(ok=>{canReopen=ok;updateSaved();});

// One request per interview, even when the player catches up to the download queue.
function getAudio(clip) {
  if (pendingAudio.has(clip)) return pendingAudio.get(clip);
  const promise = loadAudio(clip).finally(()=>pendingAudio.delete(clip));
  pendingAudio.set(clip,promise);
  return promise;
}
async function loadAudio(clip) {
  if (!/^interview_\d+$/.test(clip)) throw new Error('Invalid interview');
  if (saved.has(clip)) {
    const blob = await read('audio',clip).catch(()=>null);
    if (blob?.size) return blob;
    saved.delete(clip);
  }
  if (!mediaAuth || !navigator.onLine) throw new Error('Missing audio');
  let file;
  if (mediaAuth.shared) {
    const result=await requestRuth({type:'hope-media',action:'audio',clip});
    file=result.audio;
  } else {
    const r=await download('/'+clip+'.m4a');
    if (!r.ok) throw new Error('Download failed');
    file=await r.blob();
  }
  if (!file?.size || signedOut) throw new Error('No audio');
  const audio = file.slice(0,file.size,'audio/mp4');
  if (downloading && db) {
    if (await write('audio',clip,audio)) saved.add(clip);
    else audioError = true;
    updateSaved();
  }
  return audio;
}
function prioritize(parts=[],index=0) {
  if (!downloading) {
    downloading = true;
    write('metadata','started',true);
  }
  queue = [...new Set([...parts.slice(index), ...display.script.sequence].map(p=>p.clip))]
    .filter(clip=>!saved.has(clip));
  fillCache();
}
async function fillCache() {
  if (filling || !db || !mediaAuth || !navigator.onLine || audioError) return;
  filling = true;
  updateSaved();
  while (queue.length && mediaAuth && navigator.onLine && !audioError) {
    const clip = queue.shift();
    if (!saved.has(clip)) await getAudio(clip).catch(()=>null);
    if ((!mediaAuth?.shared && !mediaAuth?.token) || !saved.has(clip)) break;
  }
  filling = false;
  updateSaved();
}
function promptLogin(message,signin=false) {
  byId('notice').textContent=message;
  byId('libraryLogin').hidden=!signin;
  byId('retryLibrary').hidden=signin;
}
connect.onclick=()=>startDropbox(false);
async function startDropbox(shared) {
  if (viewer.role!=='owner') return;
  connect.disabled = true;
  const state = random(), verifier = random();
  const code_challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  session.setItem('hope-login',JSON.stringify({state, verifier, shared, back:location.pathname+location.hash}));
  const params = new URLSearchParams({client_id:appKey,redirect_uri:redirect,response_type:'code',
    code_challenge,code_challenge_method:'S256',state,scope:'files.content.read files.metadata.read',token_access_type:'offline'});
  location.assign('https://www.dropbox.com/oauth2/authorize?'+params);
}
async function finishMediaLogin() {
  const query = new URLSearchParams(location.search);
  if (!query.has('code') && !query.has('error')) return;
  const req = JSON.parse(session.getItem('hope-login') || 'null');
  session.removeItem('hope-login');
  history.replaceState(null,'','/');
  if (!req || !req.state || query.get('state')!==req.state) return;
  if (/^\/(?:(?:gallery|interviews(?:\/\d+)?|scripts?)\/?)?(?:#(?:interview_\d+(?::\d+)?|script_\d+|favorites|word-\d+))?$/.test(req.back)) history.replaceState(null,'',req.back);
  if (req.shared) {
    const result=query.has('code') && await requestRuth({type:'hope-media',action:'connect',
      verifier:req.verifier,code:query.get('code')});
    return {setup:result?.ready===true};
  }
  if (!query.has('code')) return;
  const response = await fetch('https://api.dropboxapi.com/oauth2/token',{method:'POST',
    body:new URLSearchParams({client_id:appKey,code:query.get('code'),grant_type:'authorization_code',
      redirect_uri:redirect,code_verifier:req.verifier})});
  if (!response.ok) return;
  const data = await response.json();
  if (data.access_token && data.account_id) return data;
}
async function openPersonalMedia(fresh) {
  const tab=JSON.parse(session.getItem('hope-session') || 'null');
  const grant=fresh ? {account:fresh.account_id,refreshToken:fresh.refresh_token}
    : await read('metadata','dropbox')?.catch(()=>null);
  const account=grant?.account || tab?.account;
  if (library?.account && account && library.account!==account) {
    if (channel) channel.postMessage({signedOut:viewer.userId});
    await clearLibrary();
    videos=null;
  }
  if (signedOut) return;
  if (fresh) {
    mediaAuth=grant;
    setMediaAccess(fresh);
    await write('metadata','dropbox',grant.refreshToken ? {account,refreshToken:grant.refreshToken} : null);
  } else {
    if (grant?.refreshToken) mediaAuth=grant;
    if (tab?.token && tab.account===account && tab.until>Date.now()) {
      mediaAuth={...grant,...tab};
      // Keep an existing pre-upgrade connection until its natural expiry.
      if (!mediaAuth.refreshToken) setTimeout(expireSession, Math.min(2147483647,tab.until-Date.now()));
    }
  }
}
async function login() {
  const back=session.getItem('hope-return');
  const failed=new URLSearchParams(location.search).get('signin')==='failed';
  session.removeItem('hope-return');
  if (back && location.pathname==='/' && (!location.search || failed)) {
    const target=new URL(back,location.origin);
    if (target.origin===location.origin) history.replaceState(null,'',target.href);
  }
  if (failed) return promptLogin('Sign-in was interrupted. Try again.',true);
  if (session.getItem('hope-closed')) return promptLogin('Signed out of Hope.',true);
  const result=navigator.onLine ? await requestRuth({type:'hope-access'})
    : {viewer:JSON.parse(localStorage.getItem('hope-viewer') || 'null')};
  if (!result.viewer?.userId || !['member','owner'].includes(result.viewer.role)) {
    if (result.error==='signin' || result.error==='denied') {
      localStorage.removeItem('hope-viewer');
      return promptLogin(result.error==='denied' ? 'This Google account does not have Hope access.' : '',true);
    }
    return promptLogin('Cannot check access to Hope. Check your connection and retry.');
  }
  viewer=result.viewer;
  localStorage.setItem('hope-viewer',JSON.stringify(viewer));
  if (channel) channel.postMessage({active:viewer.userId});
  const fresh=viewer.role==='owner' && await finishMediaLogin().catch(()=>null);
  if (viewer.role==='owner' && (fresh?.setup!==undefined || new URLSearchParams(location.search).get('setup')==='media')) {
    history.replaceState(null,'','/');
    const ready=fresh?.setup ?? viewer.mediaReady;
    const action=byId('retryLibrary');
    action.textContent=ready ? 'Open interviews' : 'Connect Dropbox for Hope';
    if (!ready) action.onclick=()=>{action.disabled=true;startDropbox(true);};
    return promptLogin(ready ? 'Shared playback is connected.' : fresh
      ? 'Please retry with the Dropbox account holding the previews.'
      : 'Allow approved Hope members to play the existing previews. This connection is read-only.');
  }
  await openLibrary();
  if (signedOut) return;
  if (viewer.role==='owner') await openPersonalMedia(fresh);
  else session.removeItem('hope-session');
  if (signedOut) return;
  if (!mediaAuth && (viewer.mediaReady || viewer.role==='member')) mediaAuth={shared:true};
  const cached=!!library;
  if (!cached) {
    const error=await syncLibrary();
    if (error==='signin') return promptLogin('',true);
    if (!library) return promptLogin('Cannot reach the private library. Check your connection and retry.');
  }
  display=library.display;
  mediaCheck=refreshVideos();
  build(cached);
  if (downloading && saved.size<display.script.sequence.length) prioritize();
}

// Ruth supplies the complete private catalog. Keep the matching cuts and
// transcripts together so a lost connection cannot leave a partial update.
async function syncLibrary() {
  if (!navigator.onLine) return 'offline';
  const {documents,error}=await requestRuth({type:'hope-library'});
  if (signedOut) return 'closed';
  const records=Object.entries(documents || {});
  const interviews=records.filter(([id])=>id.startsWith('interview_')).sort((a,b)=>a[1].position-b[1].position);
  if (!documents?.film || !interviews.length) return error || 'unavailable';
  needsLogin=false;
  updateSyncStatus();
  const script={...documents.film,sources:{},sequence:[]}, previews={}, transcripts={};
  for (const [id,item] of interviews) {
    script.sequence.push(item.range);
    script.sources[id]=item.source;
    previews[id]=item.preview;
    transcripts[id]=item.transcript;
  }
  const edits=new Map(records.filter(([id])=>id.startsWith('script_')));
  library={display:{script,previews,transcripts},edits,account:mediaAuth?.account || library?.account};
  scripts.clear();
  for (const [id,edit] of edits) scripts.set(id,edit);
  if (!await write('metadata','library',library)) audioError=true;
}

// This optional inventory only updates video badges. It never gates reading.
async function refreshVideos() {
  if (!mediaAuth || !navigator.onLine) return;
  if (mediaAuth.shared) {
    videos=new Set(display.script.sequence.map(part=>part.clip));
    return;
  }
  try {
    const available=new Set();
    let cursor;
    do {
      const r=await dropboxRequest('https://api.dropboxapi.com/2/files/list_folder'+(cursor?'/continue':''),
        {'Content-Type':'application/json'},JSON.stringify(cursor?{cursor}:{path:''}));
      if (!r.ok || signedOut) return;
      const page=await r.json();
      for (const file of page.entries) {
        if (file['.tag']==='file' && file.size>0 && /^interview_\d+\.mp4$/.test(file.name)) available.add(file.name.slice(0,-4));
      }
      cursor=page.has_more && page.cursor;
    } while (cursor);
    videos=available;
    await write('metadata','videos',videos);
  } catch { /* Cached media remains playable. */ }
}
async function download(path) {
  return dropboxRequest('https://content.dropboxapi.com/2/files/download',{'Dropbox-API-Arg':JSON.stringify({path})});
}
function clipName(clip) {
  const source = display.script.sources[clip];
  return source.names.join(', ')+(source.probable?' (probable)':'');
}
const number = clip => 'Interview '+clip.split('_')[1];
const preview = clip => display.previews[clip];
const hasVideo = clip => videos ? videos.has(clip) : preview(clip).video;
const interviewPath = (clip,word) => '/interviews/'+clip.split('_')[1]+(word==null?'':'#word-'+word);
const picture = clip => 'data:image/jpeg;base64,'+preview(clip).jpg;

// The private collection crosses the same trusted bridge as names and favorites. Credentials stay on each site.
const ruthOrigin = location.hostname==='hope.danvallentyne.com'
  ? 'https://ruth.danvallentyne.com' : 'https://ruth.olas.cc';
for (const id of ['libraryLogin','ruthSignIn','ruthLogin']) {
  const link=byId(id);
  link.href=ruthOrigin+'/hope-login';
  link.addEventListener('click',()=>{
    session.setItem('hope-return',location.pathname+location.search+location.hash);
    session.removeItem('hope-closed');
  });
}
let connection, needsLogin=false, syncFailures=0, syncIssue='', lastSync=0, localError=false;
const syncDialog=byId('syncDialog');
function updateSyncStatus() {
  const state=!navigator.onLine ? 'offline' : needsLogin ? 'signin'
    : syncFailures>=2 || localError ? 'error' : '';
  syncLogin.hidden=!state;
  syncLogin.dataset.state=state;
  syncLogin.title=state==='offline' ? 'Favorites offline' : state==='signin' ? 'Sign in to sync favorites' : 'Favorites sync problem';
  syncLogin.setAttribute('aria-label',syncLogin.title);
  byId('loginIcon').toggleAttribute('hidden',state!=='signin');
  byId('cloudIcon').toggleAttribute('hidden',state==='signin');
  byId('cloudAlert').toggleAttribute('hidden',state!=='error');
  byId('ruthSignIn').hidden=state!=='signin';
  byId('syncRetry').disabled=!navigator.onLine || sendingFavorites;
  byId('syncCount').textContent=pendingFavorites.size;
  byId('syncTime').textContent=lastSync ? new Date(lastSync).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'}) : 'No sync confirmed';
  byId('syncIssue').textContent=localError ? 'This browser could not save favorites locally.'
    : state==='offline' ? 'Offline. Changes will sync when you reconnect.'
    : needsLogin ? 'Hope needs you to sign in.'
    : sendingFavorites ? 'Syncing…' : syncIssue || (pendingFavorites.size ? 'Waiting to sync.' : 'Favorites synced.');
}
syncLogin.onclick=()=>{updateSyncStatus();syncDialog.showModal();};
byId('closeSync').onclick=()=>syncDialog.close();
byId('syncRetry').onclick=()=>{disconnectRuth();syncFavorites();};
byId('ruthSignIn').onclick=()=>syncDialog.close();
window.addEventListener('offline',()=>{disconnectRuth();updateSyncStatus();});
window.addEventListener('online',updateSyncStatus);

// Share the small Ruth page. Each request has its own private response port.
function disconnectRuth(link=connection) {
  if (!link || connection!==link) return;
  connection=null;
  link.frame.remove();
  for (const cancel of link.pending) cancel();
}
function ruthConnection() {
  if (connection) return connection;
  const frame=document.createElement('iframe');
  const link=connection={frame,loaded:false,pending:new Set()};
  frame.hidden=true;
  frame.src=ruthOrigin+'/hope-titles';
  frame.onload=()=>{link.loaded=true;};
  document.body.append(frame);
  return link;
}
const versionLabel = id => 'Version '+Number(id.slice(7));
const scriptName = id => titles[id] || scripts.get(id)?.title || versionLabel(id);
const optionLabel = id => id==='favorites' ? 'Favorites ('+favorites.size+')'
  : scriptName(id)===versionLabel(id) ? versionLabel(id) : versionLabel(id)+' · '+scriptName(id);
const requestTitles = (id,title) => requestRuth({type:'hope-titles',id,title});
function requestRuth(message) {
  if (!navigator.onLine || signedOut) return Promise.resolve({error:'offline'});
  const link=ruthConnection();
  return new Promise(resolve=>{
    const pipe=new MessageChannel();
    let stage='loading';
    const cancel=()=>finish({error:navigator.onLine?'unavailable':'offline',stage});
    const finish=response=>{
      clearTimeout(timer);
      link.pending.delete(cancel);
      link.frame.removeEventListener('load',send);
      pipe.port1.close();
      if (response.error==='changed' || (viewer && response.error==='denied')) location.reload();
      if (response.error==='signin') {
        needsLogin=true;
        updateSyncStatus();
      }
      resolve(response);
    };
    const send=()=>{
      stage='connection';
      link.frame.contentWindow.postMessage({...message,userId:viewer?.userId,progress:true},ruthOrigin,[pipe.port2]);
    };
    const timer=setTimeout(()=>{
      cancel();
      // A slow library download need not interrupt a working favorites connection.
      if (stage!=='database' || message.type==='hope-favorites') disconnectRuth(link);
    },message.type==='hope-media'?60000:message.type==='hope-library'?30000:12000);
    link.pending.add(cancel);
    pipe.port1.onmessage=e=>{
      if (e.data.stage) stage=e.data.stage;
      else finish({...e.data,stage});
    };
    if (link.loaded) send();
    else link.frame.addEventListener('load',send,{once:true});
  });
}
function applyTitles(names) {
  titles=names;
  write('metadata','titles',titles);
  const versions=byId('versions');
  for (const option of versions.options) option.textContent=optionLabel(option.value);
  const heading=byId('documentary').querySelector('h2');
  if (heading && versions.value!=='favorites') heading.textContent=scriptName(versions.value);
}
function setupRename(versions) {
  const dialog=byId('nameDialog'), field=byId('scriptName'), save=byId('saveName');
  const message=byId('nameMessage'), link=byId('ruthLogin');
  let id, revision=0;
  async function refreshNames() {
    if (!navigator.onLine || !versions.length || signedOut) return;
    const request=++revision;
    const result=await requestTitles();
    if (request===revision && !signedOut && result.titles) applyTitles(result.titles);
  }
  byId('rename').onclick=()=>{
    id=versions.value;
    byId('nameLabel').textContent='Rename '+versionLabel(id);
    field.value=scriptName(id);
    field.disabled=save.disabled=false;
    link.hidden=true;
    message.textContent='';
    dialog.showModal();
    field.select();
  };
  field.oninput=()=>{save.disabled=!field.value.trim();};
  byId('cancelName').onclick=()=>dialog.close();
  byId('editName').onsubmit=async e=>{
    e.preventDefault();
    const name=field.value.trim();
    if (!name || save.disabled) return;
    if (name===scriptName(id)) return dialog.close();
    if (!navigator.onLine) {
      message.textContent='Reconnect to save this name in Ruth.';
      return;
    }
    ++revision;
    field.disabled=save.disabled=byId('cancelName').disabled=true;
    dialog.oncancel=event=>event.preventDefault();
    message.textContent='Saving…';
    link.hidden=true;
    const result=await requestTitles(id,name);
    field.disabled=save.disabled=byId('cancelName').disabled=false;
    dialog.oncancel=null;
    if (signedOut) return;
    if (result.titles?.[id]===name) {
      applyTitles(result.titles);
      dialog.close();
    } else {
      link.hidden=result.error!=='signin';
      message.textContent=link.hidden ? 'Could not save in Ruth. Try again.' : 'Name not saved.';
    }
  };
  return refreshNames;
}

const favoriteKey = ({clip,startWord,endWord})=>clip+':'+startWord+':'+endWord;
const viewingFavorites = ()=>!byId('scripts').hidden && byId('versions').value==='favorites';
function paintHeart(button) {
  const key=button.dataset.favorite;
  button.setAttribute('aria-pressed',favorites.has(key));
  button.classList.toggle('pending',pendingFavorites.has(key));
}
function favoriteButton(range,time) {
  const button=document.createElement('button');
  button.type='button';
  button.className='heart';
  button.dataset.favorite=favoriteKey(range);
  button.setAttribute('aria-label','Favorite paragraph at '+clock(time));
  button.innerHTML='<svg aria-hidden="true"><use href="#heart"/></svg>';
  paintHeart(button);
  button.onclick=async e=>{
    e.stopPropagation();
    const key=button.dataset.favorite, saved=!favorites.has(key);
    if (saved) favorites.set(key,range);
    else favorites.delete(key);
    pendingFavorites.set(key,{...range,saved});
    await refreshFavorites(true);
    syncFavorites();
  };
  return button;
}
async function refreshFavorites(changed) {
  const savedLocally=write('metadata','favorites',{favorites,pendingFavorites,lastSync});
  document.querySelectorAll('.heart').forEach(paintHeart);
  byId('versions').querySelector('[value="favorites"]').textContent=optionLabel('favorites');
  if (changed && viewingFavorites()) {
    clearPlayer();
    showVersion('favorites');
  }
  localError=!await savedLocally;
  updateSyncStatus();
}
// Only send the latest choice per passage. A tap during a request stays queued.
async function syncFavorites() {
  if (sendingFavorites || signedOut) return;
  clearTimeout(favoriteRetry);
  sendingFavorites=true;
  updateSyncStatus();
  try {
    do {
      if (!navigator.onLine) return;
      const change=pendingFavorites.values().next().value;
      const result=await requestRuth({type:'hope-favorites',change});
      if (signedOut) return;
      const rows=result.favorites;
      // An acknowledged save must also be present in the returned list.
      const confirmed=Array.isArray(rows) && (!change ||
        rows.some(row=>favoriteKey(row)===favoriteKey(change))===change.saved);
      if (!confirmed) {
        if (result.error==='offline' || result.error==='signin') return;
        syncFailures++;
        const problems={
          loading:'The Hope sync page did not load.',
          connection:'The Hope sync page did not answer.',
          session:'The Hope session check did not finish.',
          database:'Hope did not confirm the favorites request.'
        };
        syncIssue=Array.isArray(rows) ? 'Hope did not confirm the latest change.'
          : result.error==='invalid' ? 'Hope rejected the passage range.'
          : problems[result.stage] || 'Hope did not return the favorites list.';
        if (result.code) syncIssue+=' ('+result.code+')';
        if (pendingFavorites.size || syncFailures<2) {
          favoriteRetry=setTimeout(syncFavorites,retryDelay);
          retryDelay=Math.min(60000,retryDelay*2);
        }
        return;
      }
      needsLogin=false;
      syncIssue='';
      syncFailures=0;
      lastSync=Date.now();
      retryDelay=2000;
      if (change && pendingFavorites.get(favoriteKey(change))===change) {
        pendingFavorites.delete(favoriteKey(change));
      }
      const updated=new Map();
      for (const range of result.favorites) {
        if (display.script.sequence.some(p=>p.clip===range.clip && p.startWord<=range.startWord && p.endWord>=range.endWord)) {
          updated.set(favoriteKey(range),range);
        }
      }
      for (const [key,{saved,...range}] of pendingFavorites) {
        if (saved) updated.set(key,range);
        else updated.delete(key);
      }
      const changed=[...updated.keys()].join()!==[...favorites.keys()].join();
      favorites=updated;
      await refreshFavorites(changed);
    } while (pendingFavorites.size);
  } finally { sendingFavorites=false; updateSyncStatus(); }
}

// Each private script_NN record contains a title and an ordered sequence of
// {clip, startWord, endWord} ranges. A clip may appear as often as needed.
function showVersion(id) {
  const status = byId('scriptStatus'), output = byId('documentary');
  byId('rename').hidden=true;
  output.replaceChildren();
  try {
    const savedList = id==='favorites';
    if (savedList && !favorites.size) {
      status.textContent = 'Tap a heart beside a paragraph to save it here.';
      return;
    }
    const version = savedList ? {title:'Favorites',sequence:[...favorites.values()]} : scripts.get(id);
    if (!version) throw new Error('Version unavailable');
    const {result,passages,total} = renderDocumentary(savedList ? version : {...version,title:scriptName(id)},display.transcripts);
    output.append(result);
    storedVersion = !!db && !audioError;
    if (passages.length) player = scriptPlayer(passages,total);
    byId('rename').hidden=savedList || viewer.role!=='owner';
    updateSaved();
    status.textContent = '';
  } catch {
    status.textContent = 'Could not open this script. Reconnect and reload to try again.';
  }
}
function build(cached) {
  const versions = byId('versions');
  const orderedIds=()=>[...scripts.keys()].sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
  let ids=orderedIds();
  for (const id of ids) versions.add(new Option(optionLabel(id),id));
  versions.add(new Option(optionLabel('favorites'),'favorites'));
  const refreshNames=setupRename(versions);
  versions.hidden = !ids.length;
  byId('emptyScripts').hidden = !!ids.length;
  versions.onchange = () => {
    history.pushState(null,'','/scripts#'+versions.value);
    route();
  };
  function renderGallery() {
    const {script,transcripts}=display;
    byId('film').textContent = script.title;
    byId('cards').replaceChildren();
    const items = [];
    for (const {clip} of script.sequence) {
      const p = preview(clip), source = script.sources[clip];
      const card = byId('card').content.firstElementChild.cloneNode(true);
      card.href = interviewPath(clip);
      card.querySelector('img').src = picture(clip);
      card.dataset.clip=clip;
      card.querySelector('.duration').textContent = duration(p.seconds);
      card.querySelector('.seq').textContent = number(clip);
      card.querySelector('h2').textContent = clipName(clip);
      card.querySelector('.note').textContent = p.note;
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
    byId('find').dispatchEvent(new Event('input'));
    updateBadges();
  }
  function updateBadges() {
    for (const card of byId('cards').children) {
      const video=hasVideo(card.dataset.clip);
      card.querySelector('.kind').hidden=!videos && !video && !saved.has(card.dataset.clip);
      card.querySelector('.kind use').setAttribute('href',video?'#play':'#audio');
      card.querySelector('.kind span').textContent=video ? 'Video' : 'Audio';
    }
  }
  renderGallery();
  mediaCheck.then(updateBadges);
  function route() {
    const {script,transcripts}=display;
    const entering=byId('scripts').hidden;
    byId('nameDialog').close();
    clearPlayer();
    // Keep old /script and /interviews bookmarks with #interview_NN[:word].
    const [hash,legacyWord] = location.hash.slice(1).split(':');
    const page = location.pathname.match(/^\/interviews\/(\d+)\/?$/);
    const chosen = page ? 'interview_'+page[1] : hash;
    const part = script.sequence.find(p=>p.clip===chosen);
    const scripts = !part && /^\/scripts?\/?$/.test(location.pathname);
    byId('gallery').hidden=!!part || scripts;
    byId('interview').hidden=!part;
    byId('scripts').hidden=!scripts;
    byId('galleryLink').removeAttribute('aria-current');
    byId('scriptLink').removeAttribute('aria-current');
    byId(scripts?'scriptLink':'galleryLink').setAttribute('aria-current','page');
    document.title = (part?clipName(chosen):scripts?'Scripts':'Interviews')+' · '+script.title;
    window.scrollTo(0,0);
    if (part) {
      const index = page ? /^word-(\d+)$/.exec(hash)?.[1] : legacyWord;
      const word = /^\d+$/.test(index) ? Number(index) : undefined;
      if (!page) history.replaceState(null,'',interviewPath(chosen,word));
      byId('number').textContent = number(chosen);
      byId('names').textContent = clipName(chosen);
      byId('names').focus({preventScroll:true});
      loadMedia(chosen);
      renderTranscript(part,transcripts,script.sources[chosen],word);
    }
    if (scripts && (ids.length || chosen==='favorites')) {
      versions.value = chosen==='favorites' || ids.includes(chosen) ? chosen : ids[0];
      showVersion(versions.value);
      if (entering) refreshNames();
      if (viewingFavorites()) syncFavorites();
    }
  }
  document.addEventListener('click',e=>{
    const a=e.target.closest('a[href]');
    if (!a || a.origin!==location.origin || e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    if (a.id==='allInterviews') {
      byId('find').value='';
      byId('find').dispatchEvent(new Event('input'));
    }
    history.pushState(null,'',a.href);
    route();
  });
  window.onpopstate=route;
  byId('gate').hidden=true;
  byId('workspace').hidden=false;
  updateSyncStatus();
  byId('logout').onclick=()=>signOut();
  let refreshing=false, refreshAgain=false, retryOnFocus=false;
  async function refresh() {
    if (signedOut || !navigator.onLine) return;
    if (refreshing) { refreshAgain=true; return; }
    refreshing=true;
    try {
      const hasChanges=pendingFavorites.size>0;
      if (hasChanges) syncFavorites();
      retryOnFocus=!!(await syncLibrary());
      if (retryOnFocus || signedOut) return;
      const oldCount=display.script.sequence.length;
      display=library.display;
      // Published interviews and edits are immutable. Leave the current
      // reader and player in place while adding new items to the library.
      if (oldCount!==display.script.sequence.length) renderGallery();
      const previous=versions.value;
      ids=orderedIds();
      if (versions.length!==ids.length+1) {
        versions.replaceChildren();
        for (const id of [...ids,'favorites']) versions.add(new Option(optionLabel(id),id));
        if (previous) versions.value=previous;
      }
      versions.hidden=!ids.length;
      byId('emptyScripts').hidden=!!ids.length;
      const target=location.pathname.match(/^\/interviews\/(\d+)\/?$/);
      if (!byId('gallery').hidden && target && display.script.sources['interview_'+target[1]]) route();
      if (!byId('scripts').hidden) {
        if (!player && !viewingFavorites()) route();
        refreshNames();
      }
      if (!hasChanges) syncFavorites();
      if (downloading) prioritize();
      updateSaved();
    } finally {
      refreshing=false;
      if (refreshAgain) { refreshAgain=false; refresh(); }
    }
  }
  window.addEventListener('online',()=>{
    mediaCheck=refreshVideos();
    mediaCheck.then(updateBadges);
    refresh();
  });
  window.addEventListener('focus',()=>{
    if (needsLogin) disconnectRuth();
    if (needsLogin || retryOnFocus) refresh();
    else if (pendingFavorites.size || viewingFavorites()) syncFavorites();
  });
  route();
  if (cached) refresh();
  else if (!viewingFavorites()) syncFavorites();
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
// Keep just the playing passage and its successor in media elements. Native
// seeking avoids expanding a full interview into a large PCM buffer on phones.
function scriptPlayer(parts,total) {
  const controls = byId('controls'), toggle = byId('toggle'), timeline = byId('timeline');
  const now = byId('nowPlaying'), output = byId('documentary');
  let current, next, selected, position = 0, playing = false, timer, scrubbing = false;
  let paragraph, resumeTimer, autoTimer, dragging = false;
  const events = new AbortController();
  const passive = {passive:true, signal:events.signal};
  controls.hidden=false;
  timeline.max=total;
  byId('length').textContent=duration(Math.round(total));

  function displayTime(time) {
    position = Math.min(total,Math.max(0,time));
    if (!scrubbing) {
      timeline.value=position;
      byId('elapsed').textContent=duration(position===total?Math.round(total):position);
    }
  }
  function setPlaying(value) {
    playing = value;
    if (!playing) stopScroll();
    toggle.querySelector('use').setAttribute('href',value?'#pause':'#play');
    toggle.setAttribute('aria-label',value?'Pause script':'Play script');
  }
  // Ignore our own smooth scroll, but yield immediately to a finger, wheel or key.
  function markAutoScroll() {
    clearTimeout(autoTimer);
    autoTimer=setTimeout(()=>{autoTimer=null;},600);
  }
  function stopScroll() {
    if (!autoTimer) return;
    clearTimeout(autoTimer);
    autoTimer=null;
    window.scrollTo({top:window.scrollY,behavior:'instant'});
  }
  function follow() {
    if (!playing || !current || current.el.paused || !paragraph || scrubbing || dragging || resumeTimer) return;
    const rect=paragraph.getBoundingClientRect();
    const top=parseFloat(getComputedStyle(controls).top)+controls.offsetHeight+18;
    const bottom=window.innerHeight-18;
    if (rect.top>=top && rect.bottom<=bottom) return;
    const gap=Math.max(0,Math.min((bottom-top)*.2,(bottom-top-rect.height)/2));
    markAutoScroll();
    window.scrollBy({top:rect.top-top-gap,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  }
  function manualScroll() {
    if (!playing && !resumeTimer) return;
    stopScroll();
    clearTimeout(resumeTimer);
    resumeTimer=setTimeout(()=>{resumeTimer=null;follow();},3000);
  }
  window.addEventListener('wheel',manualScroll,passive);
  window.addEventListener('touchmove',e=>{
    if (e.target===timeline) return;
    dragging=true;
    manualScroll();
  },passive);
  function endDrag() {
    if (!dragging) return;
    dragging=false;
    manualScroll();
  }
  window.addEventListener('touchend',endDrag,passive);
  window.addEventListener('touchcancel',endDrag,passive);
  window.addEventListener('keydown',e=>{
    if (e.target.closest?.('input,select,textarea,button')) return;
    if (['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(e.key)) manualScroll();
  },passive);
  window.addEventListener('scroll',()=>autoTimer ? markAutoScroll() : manualScroll(),passive);

  function select(part,time) {
    if (selected!==part) {
      selected?.section.classList.remove('current');
      selected=part;
      part?.section.classList.add('current');
    }
    const active=part?.paragraphs.findLast(p=>p.start<=time+.0001)?.node ?? part?.paragraphs[0]?.node;
    if (paragraph===active) return;
    paragraph?.removeAttribute('aria-current');
    paragraph=active;
    paragraph?.setAttribute('aria-current','true');
    follow();
  }
  function release(slot) {
    if (!slot) return;
    slot.closed = true;
    const el = slot.el;
    el.onloadedmetadata=el.oncanplay=el.onplaying=el.onpause=el.ontimeupdate=el.onended=el.onerror=null;
    el.pause();
    el.removeAttribute('src');
    el.load();
    if (slot.url) URL.revokeObjectURL(slot.url);
  }
  function reset() {
    clearTimeout(timer);
    release(current);
    release(next);
    current = next = null;
  }
  function failed(slot) {
    if (slot.closed) return;
    slot.failed=true;
    if (slot!==current) return;
    setPlaying(false);
    byId('scriptLogin').hidden=!!mediaAuth || !navigator.onLine;
    now.textContent=!navigator.onLine ? 'Reconnect to load '+number(slot.part.clip) : !mediaAuth ? 'Audio not saved on this device' : 'Audio unavailable · Tap play to retry';
    reset();
    updateSaved();
  }
  function prepare(index,time) {
    if (index>=parts.length) return null;
    const el=new Audio(), part=parts[index], slot={index,el,part};
    el.preload='auto';
    el.onloadedmetadata=()=>{
      if (time>=el.duration) return failed(slot);
      el.currentTime=time;
    };
    el.oncanplay=()=>{
      if (el.seeking || el.currentTime<time-0.1 || slot.ready) return;
      slot.ready=true;
      if (slot===current && playing) playReady(slot);
    };
    el.onplaying=()=>{
      if (slot!==current || !playing) return;
      now.textContent=clipName(part.clip);
      tick(slot);
      follow();
    };
    el.ontimeupdate=()=>tick(slot);
    el.onended=()=>advance(slot);
    el.onpause=()=>{
      if (slot!==current || !playing || el.ended) return;
      if (el.currentTime>=part.end-.06) advance(slot);
      else pause();
    };
    el.onerror=()=>failed(slot);
    getAudio(part.clip).then(blob=>{
      if (slot.closed) return;
      slot.url=URL.createObjectURL(blob);
      el.src=slot.url+'#t='+time+','+part.end;
      el.load();
    }).catch(()=>failed(slot));
    return slot;
  }
  function playReady(slot) {
    if (slot.failed) return failed(slot);
    if (!slot.ready) {now.textContent='Loading '+number(slot.part.clip)+'…';return;}
    slot.el.play().catch(err=>{
      if (slot!==current || !playing || err.name==='AbortError') return;
      setPlaying(false);
      now.textContent='Tap play to continue';
    });
  }
  function tick(slot) {
    if (slot!==current || !playing || !slot.ready || slot.el.seeking) return;
    const {el,part}=slot;
    const remaining=part.end-el.currentTime;
    displayTime(part.offset+Math.max(0,el.currentTime-part.start));
    if (remaining<=.015) return advance(slot);
    select(part,el.currentTime);
    clearTimeout(timer);
    if (!el.paused) timer=setTimeout(()=>tick(slot),Math.max(10,remaining*1000-8));
  }
  function advance(slot) {
    if (slot!==current || !playing) return;
    clearTimeout(timer);
    release(slot);
    current=next;
    next=null;
    if (!current) {
      setPlaying(false);
      displayTime(total);
      select(null);
      now.textContent='End of script';
      return;
    }
    displayTime(current.part.offset);
    select(current.part,current.part.start);
    next=prepare(current.index+1,parts[current.index+1]?.start);
    playReady(current);
  }
  function pause() {
    setPlaying(false);
    clearTimeout(timer);
    current?.el.pause();
    now.textContent='Paused';
  }
  function jump(time,play) {
    reset();
    setPlaying(play);
    displayTime(time>=total && play ? 0 : time);
    const index=parts.findLastIndex(part=>part.offset<=position+.0001);
    const part=parts[index];
    const sourceTime=part.start+(position-part.offset);
    select(part,sourceTime);
    now.textContent=clipName(part.clip);
    if (!play) return;
    current=prepare(index,sourceTime);
    next=prepare(index+1,parts[index+1]?.start);
    prioritize(parts,index);
    playReady(current);
  }
  toggle.onclick=()=>{
    if (playing) return pause();
    if (!current) return jump(position,true);
    setPlaying(true);
    playReady(current);
  };
  timeline.oninput=()=>{
    scrubbing=true;
    byId('elapsed').textContent=duration(+timeline.value);
  };
  timeline.onchange=()=>{
    scrubbing=false;
    jump(+timeline.value,playing && +timeline.value<total);
  };
  output.onclick=e=>{
    if (e.target.closest('a') || !getSelection().isCollapsed) return;
    const section=e.target.closest('[data-passage]');
    if (!section) return;
    const part=parts[+section.dataset.passage];
    const node=e.target.closest('p');
    const paragraph=part.paragraphs.find(p=>p.node===node);
    jump(part.offset+(paragraph ? paragraph.start-part.start : 0),true);
  };
  displayTime(0);
  setPlaying(false);
  now.textContent='Play script';
  return {dispose(){
    events.abort();
    clearTimeout(resumeTimer);
    stopScroll();
    reset();
    select(null);
    controls.hidden=byId('scriptLogin').hidden=true;
    toggle.onclick=timeline.oninput=timeline.onchange=output.onclick=null;
  }};
}

let player;
function clearPlayer() {
  player?.dispose();
  player = null;
  currentPreview = null;
  if (active) {
    active.pause();
    active.ontimeupdate = active.onerror = active.onplaying = active.onloadedmetadata = null;
    active.removeAttribute('src');
    active.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    active = null;
  }
  byId('caption').textContent='';
  byId('still').removeAttribute('src');
}
function playInterviewAt(time) {
  const turn=currentPreview, el=active;
  if (!turn) return;
  if (!el?.hasAttribute('src')) {
    turn.pendingTime=time;
    return;
  }
  el.currentTime=time;
  el.play().catch(error=>{
    if (turn!==currentPreview || error.name!=='NotAllowedError') return;
    byId('message').textContent='Tap play to start the paragraph.';
    el.onplaying=()=>{byId('message').textContent='';};
  });
}
async function loadMedia(clip) {
  const turn=currentPreview={};
  connect.hidden=byId('videoLogin').hidden=true;
  byId('message').textContent='';
  media.hidden=sound.hidden=byId('still').hidden=byId('caption').hidden=true;
  if (mediaAuth) await mediaCheck;
  if (turn!==currentPreview) return;
  const p={...preview(clip),video:!!mediaAuth && navigator.onLine && hasVideo(clip)};
  const el = active = p.video ? media : sound;
  const caption=byId('caption'), still=byId('still'), message=byId('message');
  byId('meta').textContent = [p.note, p.credit && 'Camera by '+p.credit].filter(Boolean).join(' · ');
  media.hidden=!p.video;
  sound.hidden=still.hidden=caption.hidden=p.video;
  if (!mediaAuth && navigator.onLine) {
    if (!saved.has(clip)) {
      still.src=picture(clip);
      connect.hidden=false;
      sound.hidden=caption.hidden=true;
      return;
    }
    byId('videoLogin').hidden=!!videos && !videos.has(clip);
  }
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
  message.textContent=p.video?'Loading video…':'Loading audio…';
  try {
    if (!/^interview_\d+$/.test(clip)) throw new Error();
    const path='/'+clip+'.mp4';
    if (p.video) {
      let link;
      if (mediaAuth.shared) {
        const result=await requestRuth({type:'hope-media',action:'video',clip});
        if (result.error==='setup') {
          if (turn===currentPreview) message.textContent='The owner needs to connect playback. The transcript is below.';
          return;
        }
        link=result.link;
      } else {
        const response=await dropboxRequest('https://api.dropboxapi.com/2/files/get_temporary_link',
          {'Content-Type':'application/json'},JSON.stringify({path}));
        if (!response.ok) throw new Error();
        ({link}=await response.json());
      }
      if (turn!==currentPreview) return;
      if (!/^https:\/\/[a-z0-9.-]+\.dropboxusercontent\.com\//i.test(link)) throw new Error();
      el.src=link;
    } else {
      const blob=await getAudio(clip);
      if (turn!==currentPreview) return;
      el.src=objectUrl=URL.createObjectURL(blob);
    }
    message.textContent='';
    el.onerror=()=>{message.textContent='Playback unavailable. Reload the page to try again.';};
    if (turn.pendingTime!=null) playInterviewAt(turn.pendingTime);
  } catch(e) {
    if (turn!==currentPreview) return;
    if (!mediaAuth && navigator.onLine) {
      message.textContent='';
      connect.hidden=false;
    } else message.textContent='Playback unavailable. The transcript is below.';
  }
}
window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
login().catch(()=>{promptLogin('Could not open the collection. Check your connection and sign in again.');});
