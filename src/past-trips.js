import { loadLegacyArchive, legacyPhotoUrl } from './supabase.js?v=pinehurst-weekend-1';
import { renderLegacyArchive, renderLegacyPhotos } from './legacy.js?v=cup-polish-1';

const views = document.querySelector('#legacyViews');
const resultsTab = document.querySelector('#legacyResultsTab');
const photosTab = document.querySelector('#legacyPhotosTab');
const photos = document.querySelector('#legacyPhotos');
const gallery = document.querySelector('#legacyGallery');
let selected;
let renewPhotosAt = 0;

function showView(tab) {
  const browsing = tab === photosTab;
  for (const button of [resultsTab, photosTab]) {
    button.setAttribute('aria-selected', String(button === tab));
    button.tabIndex = button === tab ? 0 : -1;
  }
  target.details.hidden = browsing;
  photos.hidden = !browsing;
  // Reuse this year's thumbnails across tab switches. Renew one-hour links on
  // the next visit shortly before expiry, never on a timer or on Results.
  if (browsing && (!gallery.hasChildNodes() || Date.now() >= renewPhotosAt)) {
    renewPhotosAt = Date.now() + 55 * 60_000;
    renderLegacyPhotos(gallery, selected, legacyPhotoUrl);
  }
}

for (const tab of [resultsTab, photosTab]) {
  tab.addEventListener('click', () => showView(tab));
  tab.addEventListener('keydown', event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const other = tab === resultsTab ? photosTab : resultsTab;
    const next = { ArrowLeft: other, ArrowRight: other, Home: resultsTab, End: photosTab }[event.key];
    if (!next) return;
    event.preventDefault();
    showView(next);
    next.focus();
  });
}

const target = {
  timeline: document.querySelector('#legacyTimeline'),
  panel: document.querySelector('#legacyEdition'),
  details: document.querySelector('#legacyDetails'),
  year: new URL(location.href).searchParams.get('year'),
  onSelect(edition) {
    if (edition === selected) return;
    selected = edition;
    // Disconnect the old thumbnails before any late signing responses can paint.
    gallery.replaceChildren();
    views.hidden = false;
    if (!photos.hidden) showView(photosTab);
  },
};
const legacyPhotoDialog = document.querySelector('#legacyPhotoDialog');
const legacyPhotoFull = document.querySelector('#legacyPhotoFull');
const legacyPhotoCaption = document.querySelector('#legacyPhotoCaption');

gallery.addEventListener('click', event => {
  const trigger = event.target.closest('.legacy-photo-open');
  if (!trigger) return;
  const image = trigger.querySelector('img');
  const caption = trigger.closest('figure')?.querySelector('figcaption')?.textContent ?? '';
  legacyPhotoFull.src = image.currentSrc || image.src;
  legacyPhotoFull.alt = image.alt;
  legacyPhotoCaption.textContent = caption;
  legacyPhotoCaption.hidden = !caption;
  if (typeof legacyPhotoDialog.showModal === 'function') legacyPhotoDialog.showModal();
  else legacyPhotoDialog.setAttribute('open', '');
});

function closePhoto() {
  if (typeof legacyPhotoDialog.close === 'function') legacyPhotoDialog.close();
  else legacyPhotoDialog.removeAttribute('open');
}

document.querySelector('#legacyPhotoClose').addEventListener('click', closePhoto);
legacyPhotoDialog.addEventListener('click', event => {
  if (event.target === legacyPhotoDialog) closePhoto();
});

try {
  renderLegacyArchive({ ...target, editions: await loadLegacyArchive() });
} catch {
  renderLegacyArchive({ ...target, editions: [], emptyMessage: 'Past trip history is temporarily unavailable.' });
}