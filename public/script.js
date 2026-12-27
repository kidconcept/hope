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
    if (cue.newpara) para = null;
    for (let j = Math.max(first, offset); j <= Math.min(last, words.length-1); j++) {
      // A clause or pause can fall inside a transcript cue. Keep the original word indices.
      const previous = words[j-1];
      if (!para || (inPara >= 16 && (/[.!?…,;:—–][”")]*$/.test(previous.text) ||
          Math.round((words[j].start - previous.end) * 1000) >= 300))) {
        para = document.createElement('p');
        para.dataset.startWord = j;
        fragment.append(para);
        inPara = 0;
      }
      para.dataset.endWord = j+1;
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
  }
  if (!Number.isInteger(first) || !Number.isInteger(endWord) || first < 0 || first > last || last >= words.length) throw new Error('Invalid word range for '+clip);
  for (const p of fragment.querySelectorAll('p')) {
    const startWord = Number(p.dataset.startWord);
    if (startWord < Number(p.dataset.endWord)) {
      p.prepend(favoriteButton({clip,startWord,endWord:Number(p.dataset.endWord)},words[startWord].start));
    }
  }
  return {fragment,words};
}

function renderDocumentary(version,transcripts) {
  if (!Array.isArray(version.sequence) || !version.sequence.length) throw new Error('Missing sequence');
  const result = document.createDocumentFragment();
  const passages = [];
  let total = 0;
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
    source.href = interviewPath(clip,startWord);
    source.textContent = number(clip)+' · '+clipName(clip);
    const timing = document.createElement('span');
    timing.textContent = clock(words[startWord].start)+' – '+clock(words[endWord-1].end);
    source.append(timing);
    const start = words[startWord].start, end = words[endWord-1].end;
    // Some brief replies have a single point timestamp. Keep the text and source.
    if (!(end > start)) {
      timing.textContent = clock(start)+' · Point only';
      section.append(source,fragment);
      result.append(section);
      continue;
    }
    const button = document.createElement('button');
    button.className = 'cue';
    button.setAttribute('aria-label','Play from '+number(clip)+' at '+clock(start));
    button.innerHTML = '<svg aria-hidden="true"><use href="#play"/></svg>';
    const heading = document.createElement('div');
    heading.className = 'passageHead';
    heading.append(button,source);
    section.append(heading,fragment);
    section.dataset.passage = passages.length;
    const paragraphs = Array.from(section.querySelectorAll('p[data-start-word]'), node=>({
      node, start:words[Number(node.dataset.startWord)].start
    }));
    passages.push({clip, start, end, offset:total, section, paragraphs});
    total += end - start;
    result.append(section);
  }
  return {result,passages,total:Math.round(total*1000)/1000};
}

function renderTranscript(part,transcripts,source,wordIndex) {
  const lines = byId('lines');
  const {fragment,words} = renderPassage(part,transcripts,true);
  lines.replaceChildren(fragment);
  lines.dataset.clip = part.clip;
  lines.dataset.source = source.transcript;
  let selected;

  function clearWord() {
    if (selected) selected.classList.remove('chosen');
    selected = null;
    byId('details').hidden = true;
  }

  function inspect(node) {
    if (!node || node === selected) return clearWord();
    if (selected) selected.classList.remove('chosen');
    selected = node;
    const index = Number(node.dataset.word);
    const word = words[index];
    node.classList.add('chosen');
    byId('quoted').textContent = word.text;
    byId('time').textContent = word.start === word.end
      ? clock(word.start) + ' (point only)' : clock(word.start)+' – '+clock(word.end);
    byId('file').textContent = source.media.split('/').pop()+'  /  Word '+(index+1);
    byId('details').hidden = false;
    node.scrollIntoView({block:'nearest'});
  }

  byId('clear').onclick = clearWord;
  lines.onclick = e => {
    if (!getSelection().isCollapsed) return;
    const paragraph = e.target.closest('p[data-start-word]');
    if (paragraph) playInterviewAt(words[paragraph.dataset.startWord].start);
    inspect(e.target.closest('[data-word]'));
  };
  lines.onkeydown = e => {
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const next = selected ? Number(selected.dataset.word) + (e.key === 'ArrowLeft' ? -1 : 1) : part.startWord;
    if (next >= part.startWord && next < part.endWord) inspect(lines.querySelector('[data-word="'+next+'"]'));
  };
  document.onkeydown = e => { if (e.key === 'Escape') clearWord(); };
  clearWord();
  if (wordIndex!=null) inspect(lines.querySelector('[data-word="'+wordIndex+'"]'));
}
