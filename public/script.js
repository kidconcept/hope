'use strict';

const clock = seconds => {
  const t = Math.round(seconds * 100);
  const two = n => String(n).padStart(2, '0');
  return two(Math.floor(t/6000)) + ':' + two(Math.floor(t/100)%60) + '.' + two(t%100);
};

// Word positions are local to each source. Ranges include startWord and exclude endWord.
function renderPassage({clip,startWord:first,endWord}, transcripts, interactive) {
  const last = endWord - 1;
  // Keep every spoken word, including repetitions and zero-duration timestamps.
  const words = [];
  const fragment = document.createDocumentFragment();
  let speaker = null, para, inPara = 0;
  for (const [ci,cue] of transcripts[clip].entries()) {
    const offset = words.length;
    for (const [wi,t] of cue.timestamps.entries()) {
      words.push({text:t[0],start:t[1],end:t[2],cue:ci,withinCue:wi});
    }
    if (words.length <= first || offset > last) continue;
    if (speaker !== cue.speaker) {
      speaker = cue.speaker;
      const h = document.createElement('div');
      h.className = 'speaker s'+speaker.replace('Speaker','');
      h.textContent = speaker.replace('Speaker','Speaker ');
      fragment.append(h);
      para = null;
    }
    if (!para || cue.newpara) {
      para = document.createElement('p');
      fragment.append(para);
      inPara = 0;
    }
    for (let j = Math.max(first, offset); j <= Math.min(last, words.length-1); j++) {
      if (inPara++) para.append(' ');
      if (interactive) {
        const span = document.createElement('span');
        span.dataset.word = j;
        span.textContent = words[j].text;
        para.append(span);
      } else {
        para.append(words[j].text);
      }
    }
    if (inPara >= 65 || (inPara >= 32 && /[.!?…][”")]*$/.test(cue.text))) para = null;
  }
  if (!Number.isInteger(first) || !Number.isInteger(endWord) || first < 0 || first > last || last >= words.length) throw new Error('Invalid word range for '+clip);
  return {fragment,words};
}

function renderDocumentary(version,transcripts) {
  if (!Array.isArray(version.sequence) || !version.sequence.length) throw new Error('Missing sequence');
  const result = document.createDocumentFragment();
  if (version.title) {
    const heading = document.createElement('h2');
    heading.textContent = version.title;
    result.append(heading);
  }
  for (const part of version.sequence) {
    const {clip,startWord,endWord} = part;
    const {fragment,words} = renderPassage(part,transcripts,false);
    const section = document.createElement('section');
    const source = document.createElement('a');
    source.className = 'read';
    source.href = interviewPath(clip)+':'+startWord;
    source.textContent = number(clip)+' · '+clipName(clip);
    const timing = document.createElement('span');
    timing.textContent = clock(words[startWord].start)+' – '+clock(words[endWord-1].end);
    source.append(timing);
    section.append(source,fragment);
    result.append(section);
  }
  return result;
}

function renderScript(script, transcripts, onSelect) {
  const el = id => document.getElementById(id);
  const article = document.querySelector('article');
  const small = matchMedia('(max-width: 800px)');
  const list = el('list'), lines = el('lines'), index = el('index');
  const parts = script.sequence;
  let selected, current, words, first, last;
  const buttons = [];
  const nameFor = clip => script.sources[clip].names.join(', ');
  const numberFor = clip => clip.replace('interview_', '');

  function menu(open) {
    const expanded = open && small.matches;
    index.classList.toggle('open',expanded);
    el('browse').setAttribute('aria-expanded', String(expanded));
    el('shade').hidden = !expanded;
    document.querySelector('header').inert = document.querySelector('main').inert = expanded;
    if (expanded) {
      buttons[current].scrollIntoView({block:'center'});
      el('shut').focus({preventScroll:true});
    }
  }

  function clearWord() {
    if (selected) selected.classList.remove('chosen');
    selected = null;
    el('details').hidden = true;
  }

  function inspect(node) {
    if (!node || node === selected) return clearWord();
    if (selected) selected.classList.remove('chosen');
    selected = node;
    const word = words[Number(node.dataset.word)];
    node.classList.add('chosen');
    el('quoted').textContent = word.text;
    el('time').textContent = word.start === word.end
      ? clock(word.start) + ' (point only)' : clock(word.start)+' – '+clock(word.end);
    el('file').textContent = script.sources[parts[current].clip].media.split('/').pop()+
      '  /  Word '+(Number(node.dataset.word)+1);
    el('details').hidden = false;
    node.scrollIntoView({block:'nearest'});
  }

  function show(i, focus = true, word) {
    if (i < 0 || i >= parts.length) return;
    clearWord();
    menu(false);
    if (current !== undefined) buttons[current].removeAttribute('aria-current');
    current = i;
    onSelect(parts[i].clip,word);
    const {clip,startWord,endWord} = parts[i];
    const source = script.sources[clip];
    first = startWord;
    last = endWord - 1;
    buttons[i].setAttribute('aria-current','true');
    if (!small.matches) buttons[i].scrollIntoView({block:'nearest'});
    el('number').textContent = 'Interview '+numberFor(clip);
    el('names').textContent = nameFor(clip)+(source.probable?' (probable)':'');
    el('position').textContent = (i+1)+' of '+parts.length;
    el('prev').disabled = i === 0;
    el('next').disabled = i === parts.length-1;
    const passage = renderPassage(parts[i],transcripts,true);
    words = passage.words;
    lines.replaceChildren(passage.fragment);
    lines.dataset.clip = clip;
    lines.dataset.source = source.transcript;
    article.scrollTop = 0;
    if (word!=null) inspect(lines.querySelector('[data-word="'+word+'"]'));
    if (focus) el('names').focus({preventScroll:true});
  }

  el('film').textContent = script.title;
  el('count').textContent = parts.length;
  for (const [i,part] of parts.entries()) {
    const button = document.createElement('button');
    const num = document.createElement('span');
    num.textContent = numberFor(part.clip);
    button.append(num, nameFor(part.clip)+(script.sources[part.clip].probable?' (probable)':''));
    button.onclick = () => show(i);
    buttons.push(button);
  }
  list.replaceChildren(...buttons);
  el('browse').onclick = () => menu(true);
  el('shut').onclick = el('shade').onclick = () => { menu(false); el('browse').focus(); };
  small.onchange = () => menu(false);
  el('prev').onclick = () => show(current-1);
  el('next').onclick = () => show(current+1);
  el('clear').onclick = clearWord;
  article.onclick = e => {
    if (getSelection().isCollapsed) inspect(e.target.closest('[data-word]'));
  };
  lines.tabIndex = 0;
  lines.setAttribute('aria-label','Transcript. Use left and right arrows to inspect individual words.');
  lines.onkeydown = e => {
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const next = selected ? Number(selected.dataset.word) + (e.key === 'ArrowLeft' ? -1 : 1) : first;
    if (next >= first && next <= last) inspect(lines.querySelector('[data-word="'+next+'"]'));
  };
  document.onkeydown = e => {
    if (e.key !== 'Escape') return;
    if (index.classList.contains('open')) el('shut').click(); else clearWord();
  };
  return show;
}

