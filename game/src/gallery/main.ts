/**
 * The city gallery page ("Santa's Other Stops", gallery.html).
 *
 * Loads `public/gallery/cities.json`, keeps only entries that pass the same
 * validator CI runs (cities.ts), and renders one postcard per city, followed by
 * an invitation card that explains how to add a city.
 *
 * Entries are contributed by the community, so every string goes into the DOM
 * via textContent (never innerHTML) and every link was already checked to be
 * https. The page has no dependency on the game bundle: it loads instantly and
 * works on a phone at a family get-together.
 */
import '../theme.css';
import './gallery.css';
import { validateGallery, type GalleryCity } from './cities';

/**
 * Where contributors go to add their city. This is deliberately the upstream
 * repo even when a fork deploys this page, because the gallery lives upstream.
 */
const ADD_YOUR_CITY_URL = 'https://github.com/harpreetsahota204/xmas_game/blob/main/docs/GALLERY.md';

const base = import.meta.env.BASE_URL;

/**
 * Builds an element with optional class and text in one call, so the card
 * markup below reads top to bottom like HTML.
 *
 * @param tag - Element tag name.
 * @param className - Optional class attribute.
 * @param text - Optional text content (set safely via textContent).
 * @returns The new element.
 */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Builds an outbound link that opens in a new tab without giving the target
 * page a handle back to this one.
 *
 * @param href - Validated https URL.
 * @param label - Visible text.
 * @param className - Button style classes.
 * @returns The anchor element.
 */
function link(href: string, label: string, className: string): HTMLAnchorElement {
  const a = el('a', className, label);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

/**
 * The inked star bullet, referencing the shared `#i-star` symbol in gallery.html.
 *
 * @returns A decorative SVG element.
 */
function starIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-star');
  svg.append(use);
  return svg;
}

/**
 * Renders one city as a postcard: thumbnail, name, maker, the local things to
 * spot, and Play / Source buttons.
 *
 * @param city - A validated gallery entry.
 * @returns The list item to append to the grid.
 */
function cityCard(city: GalleryCity): HTMLLIElement {
  const card = el('li', city.original ? 'postcard is-original' : 'postcard');

  const frame = el('div', 'postcard-photo');
  const img = el('img');
  img.src = `${base}gallery/${city.image}`;
  img.alt = `Santa's sleigh over ${city.city} at night`;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.width = 640;
  img.height = 360;
  // A missing or broken thumbnail falls back to the inked night-sky frame
  // rather than the browser's broken-image icon.
  img.addEventListener('error', () => img.remove(), { once: true });
  frame.append(img);
  if (city.original) frame.append(el('span', 'ribbon', 'The original'));

  const body = el('div', 'postcard-body');
  const title = el('h2', 'postcard-city', city.city);
  const region = el('p', 'postcard-region', city.region);
  const maker = el('p', 'postcard-maker');
  maker.append('Made by ', el('strong', undefined, city.madeBy));

  const lookHeading = el('p', 'look-heading', 'Locals will spot');
  const look = el('ul', 'look-list');
  for (const item of city.lookFor) {
    const li = el('li');
    li.append(starIcon(), el('span', undefined, item));
    look.append(li);
  }

  const actions = el('div', 'postcard-actions');
  actions.append(
    link(city.playUrl, `Play ${city.city}`, 'ink-button primary'),
    link(city.repoUrl, 'Source', 'ink-button'),
  );

  body.append(title, region, maker, lookHeading, look, actions);
  card.append(frame, body);
  return card;
}

/**
 * The closing card: an invitation to add a city, in three steps. Always shown,
 * so a gallery with one city still points somewhere.
 *
 * @returns The list item to append after the cities.
 */
function inviteCard(): HTMLLIElement {
  const card = el('li', 'postcard invite');
  card.append(el('h2', 'postcard-city', 'Your city next?'));
  card.append(
    el(
      'p',
      'invite-lede',
      'Fork the game, point your coding agent at it, and swap in your own streets and landmarks. Then send it here.',
    ),
  );
  const steps = el('ol', 'invite-steps');
  for (const step of [
    'Fork the repo and turn on GitHub Pages',
    'Swap in your own streets, landmarks and local touches',
    'Add your city to this gallery with a pull request or a quick form',
  ]) {
    steps.append(el('li', undefined, step));
  }
  card.append(steps, link(ADD_YOUR_CITY_URL, 'How to add your city', 'ink-button primary'));
  return card;
}

/** Fetches, validates and renders the gallery; shows a plain message on failure. */
async function main(): Promise<void> {
  const status = document.querySelector<HTMLParagraphElement>('#gallery-status');
  const grid = document.querySelector<HTMLUListElement>('#gallery-grid');
  if (!status || !grid) return;

  try {
    const response = await fetch(`${base}gallery/cities.json`, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { cities, problems } = validateGallery(await response.json());
    // CI should have caught these; log them for whoever is debugging a deploy.
    if (problems.length > 0) console.warn('Gallery entries skipped:', problems);

    // The original first, then everyone else alphabetically by city.
    cities.sort((a, b) => Number(Boolean(b.original)) - Number(Boolean(a.original)) || a.city.localeCompare(b.city));
    grid.append(...cities.map(cityCard), inviteCard());
    status.textContent = cities.length === 1 ? '1 city on the route' : `${cities.length} cities on the route`;
  } catch (error) {
    console.error('Could not load the gallery', error);
    status.textContent = "The route map didn't load. Try refreshing the page.";
    grid.append(inviteCard());
  }
}

void main();
