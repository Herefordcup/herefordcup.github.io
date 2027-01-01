import { loadLegacyArchive, legacyPhotoUrl } from './supabase.js?v=pinehurst-weekend-1';
import { renderLegacyArchive } from './legacy.js?v=pinehurst-weekend-1';

const target = {
  timeline: document.querySelector('#legacyTimeline'),
  details: document.querySelector('#legacyDetails'),
  gallery: document.querySelector('#legacyGallery'),
  photoUrl: legacyPhotoUrl,
  year: new URL(location.href).searchParams.get('year'),
};
const legacyPhotoDialog = document.querySelector('#legacyPhotoDialog');
const legacyPhotoFull = document.querySelector('#legacyPhotoFull');
const legacyPhotoCaption = document.querySelector('#legacyPhotoCaption');

target.gallery.addEventListener('click', event => {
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