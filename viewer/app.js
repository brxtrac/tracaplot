const displays = {
  qa: ['💬', 'Community answer'],
  announcement: ['📣', 'Signal drop'],
  decision: ['🤝', 'Agreement'],
  timeline: ['🗺️', 'Trail marker'],
  note: ['💡', 'Community insight'],
  memory: ['🧠', 'Community memory']
};

const list = document.querySelector('#memory-list');
const status = document.querySelector('#memory-status');
const graphName = document.querySelector('#graph-name');
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const pageNumber = document.querySelector('#page-number');
const filterButtons = [...document.querySelectorAll('[data-kind]')];
let kind = '';
let page = 0;

function addText(parent, tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  parent.append(element);
  return element;
}

function render(items) {
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    addText(empty, 'strong', '', 'No memory on this trail yet.');
    addText(empty, 'p', '', 'Try another filter, or return after community knowledge is published.');
    list.append(empty);
    return;
  }
  items.forEach((item) => {
    const display = displays[item.kind] || displays.memory;
    const article = document.createElement('article');
    article.className = 'memory-card';
    const node = document.createElement('span');
    node.className = 'trail-node';
    node.setAttribute('aria-hidden', 'true');
    node.textContent = display[0];
    article.append(node);

    const header = document.createElement('div');
    header.className = 'card-header';
    addText(header, 'p', 'kind', display[1]);
    addText(header, 'time', 'date', item.created ? new Date(item.created).toLocaleDateString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric'
    }) : 'Date unavailable');
    article.append(header);
    addText(article, 'h3', '', item.title || item.summary || 'Untitled memory');
    if (item.summary && item.summary !== item.title) addText(article, 'p', 'summary', item.summary);

    const topics = document.createElement('div');
    topics.className = 'topics';
    (item.topics || []).forEach((topic) => addText(topics, 'span', '', topic));
    if (topics.childElementCount) article.append(topics);

    const provenance = document.createElement('p');
    provenance.className = 'provenance';
    const source = item.provenance === 'user_teach' ? 'Taught by community' : 'Observed in Telegram';
    provenance.textContent = `DKG provenance · ${source}${item.confidence ? ` · confidence ${item.confidence}` : ''}${item.eventId ? ` · ${item.eventId.slice(0, 12)}` : ''}`;
    article.append(provenance);
    list.append(article);
  });
}

async function loadMemory() {
  list.setAttribute('aria-busy', 'true');
  status.textContent = 'Reading DKG community memory…';
  previous.disabled = true;
  next.disabled = true;
  try {
    const params = new URLSearchParams({ page: String(page) });
    if (kind) params.set('kind', kind);
    const response = await fetch(`/api/memory?${params}`);
    if (!response.ok) throw new Error('Memory unavailable');
    const data = await response.json();
    graphName.textContent = data.contextGraph;
    render(data.items);
    status.textContent = `${data.items.length} grounded ${data.items.length === 1 ? 'artefact' : 'artefacts'}`;
    previous.disabled = page === 0;
    next.disabled = !data.hasNext;
    pageNumber.textContent = `Page ${page + 1}`;
  } catch {
    render([]);
    status.textContent = 'DKG memory unavailable. Retry shortly.';
  } finally {
    list.setAttribute('aria-busy', 'false');
  }
}

filterButtons.forEach((button) => button.addEventListener('click', () => {
  kind = button.dataset.kind;
  page = 0;
  filterButtons.forEach((candidate) => candidate.classList.toggle('active', candidate === button));
  loadMemory();
}));
previous.addEventListener('click', () => { page = Math.max(0, page - 1); loadMemory(); });
next.addEventListener('click', () => { page += 1; loadMemory(); });
loadMemory();
