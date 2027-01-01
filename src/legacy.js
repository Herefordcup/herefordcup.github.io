export const knownLegacyTrips = [
  { edition_year: 2023, venue: 'Barefoot', destination: 'Myrtle Beach', status: 'completed', legacy_results: [], legacy_photos: [] },
  { edition_year: 2024, venue: 'Innisbrook', destination: 'Tampa', status: 'completed', legacy_results: [], legacy_photos: [] },
  { edition_year: 2025, venue: 'PGA Frisco', destination: 'Texas', status: 'completed', legacy_results: [], legacy_photos: [] },
  { edition_year: 2026, venue: 'Kiawah', destination: 'South Carolina', status: 'completed', legacy_results: [], legacy_photos: [] },
  { edition_year: 2027, venue: 'Pinehurst', destination: 'North Carolina', status: 'planned', legacy_results: [], legacy_photos: [] },
];

function node(tag, className, text) {
  const value = document.createElement(tag);
  if (className) value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}

function normalizedEditions(editions) {
  return [...(editions ?? [])]
    .sort((left, right) => left.edition_year - right.edition_year);
}

function recordedNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function normalizeLegacyText(value) {
  return String(value ?? '')
    .replace(/ΓÇ[ôö]|┬╖|[–—·]/g, ' - ')
    .replace(/\s+-\s+/g, ' - ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function normalizeLegacyEntry(value, editionYear) {
  const text = normalizeLegacyText(value).replace(/\bPimental\b/g, 'Pimentel');
  if (![2024, 2025].includes(Number(editionYear))) return text;
  return text
    .replace(/\bnames?\s+not\s+listed\b/gi, 'TBD')
    .replace(/\bnot\s+listed\b/gi, 'TBD')
    .replace(/(^|[\s/(])\?(?=$|[\s/,).])/gu, '$1TBD')
    .replace(/\?(?=$|\s*[/,).])/gu, '')
    .replace(/^(?:Blue|White):\s*/i, '')
    .replace(/\s*\/\s*/g, ' & ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function legacyOutcome(edition = {}) {
  if (edition.winner_name) {
    return { label: 'CHAMPION', title: edition.winner_name, score: edition.final_score || null };
  }
  const confirmedTie = edition.score_confidence === 'confirmed'
    && recordedNumber(edition.cardinal_total)
    && recordedNumber(edition.silver_total)
    && Math.abs(edition.cardinal_total - edition.silver_total) < 0.000001;
  if (confirmedTie && edition.final_score) {
    return { label: 'FINAL RESULT', title: 'Tie', score: edition.final_score };
  }
  return null;
}

function resultIsUnresolved(result) {
  if (!recordedNumber(result.points_available)) return false;
  const blue = recordedNumber(result.cardinal_points) ? result.cardinal_points : null;
  const white = recordedNumber(result.silver_points) ? result.silver_points : null;
  return result.confidence === 'unresolved'
    || blue === null
    || white === null
    || blue + white < result.points_available;
}

export function groupLegacyResults(results = []) {
  const groups = new Map();
  const ordered = [...results]
    .filter(result => result.public_visible !== false && result.event_group?.trim() !== 'Reconciliation')
    .sort((left, right) => Number(left.sort_order ?? 0) - Number(right.sort_order ?? 0));
  for (const result of ordered) {
    const name = (normalizeLegacyText(result.event_group) || 'Other results')
      .replace(/^Match(?=\s+\d+\b)/i, 'Round');
    if (!groups.has(name)) {
      groups.set(name, {
        name,
        results: [],
        pointsAvailable: 0,
        bluePoints: 0,
        whitePoints: 0,
        unresolvedRows: 0,
        hasPoints: false,
      });
    }
    const group = groups.get(name);
    group.results.push(result);
    if (recordedNumber(result.points_available)) group.pointsAvailable += result.points_available;
    if (recordedNumber(result.cardinal_points)) {
      group.bluePoints += result.cardinal_points;
      group.hasPoints = true;
    }
    if (recordedNumber(result.silver_points)) {
      group.whitePoints += result.silver_points;
      group.hasPoints = true;
    }
    if (resultIsUnresolved(result)) group.unresolvedRows += 1;
  }
  return [...groups.values()];
}

function pointsText(value) {
  return recordedNumber(value) ? String(value) : '—';
}

export function legacyMatchupText(result = {}, editionYear) {
  const sides = [result.cardinal_entry, result.silver_entry]
    .map(value => normalizeLegacyEntry(value, editionYear))
    .filter(Boolean)
    .join(' vs ');
  return sides || normalizeLegacyText(result.label);
}

export function legacyResultText(result = {}, editionYear) {
  if (!recordedNumber(result.cardinal_points) || !recordedNumber(result.silver_points)) {
    return 'Result not recorded';
  }
  // A generated skills row records the award for one place, not a match win.
  if (result.source_type === 'skills') return result.result || 'Result not recorded';
  if (result.cardinal_points > result.silver_points) {
    return `${normalizeLegacyEntry(result.cardinal_entry, editionYear) || 'Blue Team'} won`;
  }
  if (result.silver_points > result.cardinal_points) {
    return `${normalizeLegacyEntry(result.silver_entry, editionYear) || 'White Team'} won`;
  }
  if (result.cardinal_points === 0) return 'No points awarded';
  return 'Points split';
}

// Never infer an unrecorded winner from a partial scorecard. The published
// edition is the authority, including for the confirmed Frisco tie.
export function winningSide(edition) {
  const result = legacyOutcome(edition);
  if (result?.label === 'FINAL RESULT' && result.title === 'Tie') return 'Tie';
  const winner = String(result?.title ?? '').trim();
  if (/^(blue|team blue|blue team)$/i.test(winner)) return 'Blue';
  if (/^(white|team white|white team)$/i.test(winner)) return 'White';
  return null;
}

export function pointPair(edition) {
  if (!legacyOutcome(edition)?.score) return [];
  // Some historic editions have a published final score but no numeric fields.
  const score = normalizeLegacyText(edition.final_score);
  const parts = /^Blue (\d+(?:\.\d+)?) - White (\d+(?:\.\d+)?)$/i.exec(score);
  if (parts) return parts.slice(1).map(Number);
  if (recordedNumber(edition.cardinal_total) && recordedNumber(edition.silver_total)) {
    return [edition.cardinal_total, edition.silver_total];
  }
  return [];
}

function completedTrips(editions) {
  return normalizedEditions(editions).filter(e => e.published !== false && e.status === 'completed').reverse();
}

export function initialEdition(editions, year) {
  const published = normalizedEditions(editions).filter(e => e.published !== false);
  return published.find(e => String(e.edition_year) === String(year)) ?? completedTrips(published)[0] ?? published.at(-1);
}

export function tripRecord(editions) {
  const record = {blue:0, white:0, ties:0};
  for (const edition of completedTrips(editions)) {
    const side = winningSide(edition);
    if (side === 'Blue') record.blue++;
    else if (side === 'White') record.white++;
    else if (side === 'Tie') record.ties++;
  }
  return record;
}

export function verifiedGroups(edition) {
  const [blue, white] = pointPair(edition);
  if (blue == null || white == null) return [];
  const groups = groupLegacyResults(edition.legacy_results);
  if (groups.some(group => group.unresolvedRows || group.results.some(item =>
    item.confidence === 'unresolved' || !recordedNumber(item.cardinal_points) || !recordedNumber(item.silver_points)))) return [];
  const agrees = (key, total) => Math.abs(groups.reduce((sum,g) => sum + g[key], 0) - total) < 1e-6;
  return agrees('bluePoints',blue) && agrees('whitePoints',white) ? groups : [];
}

export function renderLegacyWinners({ container, record, editions, emptyMessage = 'Results will appear after they are published.' }) {
  const completed = completedTrips(editions);
  container.replaceChildren();
  record.replaceChildren();
  const { blue, white, ties } = tripRecord(completed);
  record.parentElement.hidden = !blue && !white && !ties;
  for (const [count, label] of [[blue, 'Blue'], [white, 'White'], [ties, ties === 1 ? 'Tie' : 'Ties']]) {
    const item = node('div');
    item.append(node('b', '', count), ` ${label}`);
    record.append(item);
  }
  if (!completed.length) container.append(node('p', 'legacy-pending', emptyMessage));
  for (const edition of completed) {
    const row = node('a', 'historyRow');
    row.href = `past-trips.html?year=${edition.edition_year}`;
    row.dataset.year = edition.edition_year;
    row.dataset.past = '';
    const side = winningSide(edition);
    const result = side === 'Tie' ? `${pointPair(edition).join('–')} tie`
      : side ? `Team ${side}` : legacyOutcome(edition)?.title || 'Result not recorded';
    const arrow = document.createElementNS('http://www.w3.org/2000/svg','svg');
    const icon = document.createElementNS(arrow.namespaceURI, 'use');
    icon.setAttribute('href', '#next');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.setAttribute('class','ic');
    arrow.append(icon);
    row.append(node('time', '', edition.edition_year), node('b','',edition.venue), node('span','',result), arrow);
    container.append(row);
  }
}

export function renderLegacyPhotos(gallery, selected, photoUrl) {
  gallery.replaceChildren();
  if (!selected || selected.published === false) return;
  if (!selected.legacy_photos?.length) {
    gallery.append(node('p', 'legacy-photo-empty', 'No photos published for this trip.'));
    return;
  }
  for (const photo of [...(selected.legacy_photos ?? [])].sort((a, b) => a.sort_order - b.sort_order)) {
    const figure = node('figure', 'legacy-photo');
    const openButton = node('button', 'legacy-photo-open');
    openButton.type = 'button';
    openButton.setAttribute('aria-label', `View ${photo.caption || `${selected.venue} ${selected.edition_year}`} full size`);
    const image = node('img');
    openButton.disabled = true;
    const unavailable = () => {
      if (gallery.contains(figure)) figure.replaceChildren(node('p', 'legacy-pending', 'Photo temporarily unavailable.'));
    };
    image.addEventListener('error', unavailable, { once: true });
    // A slow response from the last tab must not paint over a new edition.
    Promise.resolve().then(() => photoUrl(photo)).then(url => {
      if (!gallery.contains(figure)) return;
      if (!url) return unavailable();
      image.src = url;
      openButton.disabled = false;
    }).catch(unavailable);
    image.alt = photo.caption || `${selected.venue} ${selected.edition_year}`;
    image.loading = 'lazy';
    openButton.append(image);
    figure.append(openButton);
    if (photo.caption) figure.append(node('figcaption', '', photo.caption));
    gallery.append(figure);
  }
}

export function renderLegacyArchive({ timeline, panel, details, editions, onSelect, year, emptyMessage = 'No published Legacy editions yet.' }) {
  const archive = normalizedEditions(editions).filter(e => e.published !== false);
  timeline.replaceChildren();
  details.replaceChildren();
  if (!archive.length) {
    details.append(node('p', 'legacy-pending', emptyMessage));
    return;
  }
  let selected = initialEdition(archive, year);

  function renderSelected() {
    details.replaceChildren();
    timeline.querySelectorAll('button').forEach(button => {
      const active = Number(button.dataset.year) === selected.edition_year;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      if (active) panel.setAttribute('aria-labelledby', button.id);
    });

    const heading = node('div', 'legacy-edition-heading');
    heading.append(node('span', '', String(selected.edition_year)));
    const title = node('div');
    title.append(node('p', 'eyebrow', selected.status === 'planned' ? 'NEXT CHAPTER' : 'CUP HISTORY'));
    title.append(node('h3', '', selected.venue));
    title.append(node('strong', '', selected.destination));
    heading.append(title);
    details.append(heading);

    const outcome = legacyOutcome(selected);
    if (outcome) {
      const winner = node('div', 'legacy-winner');
      winner.append(node('small', '', outcome.label));
      winner.append(node('strong', '', outcome.title));
      if (outcome.score) winner.append(node('span', '', normalizeLegacyText(outcome.score)));
      details.append(winner);
    } else {
      details.append(node('p', 'legacy-pending', selected.status === 'planned'
        ? 'The Pinehurst chapter is still being written.'
        : 'Winner and score details can be added from Tournament Admin.'));
    }

    const resultGroups = groupLegacyResults(selected.legacy_results ?? []);
    if (selected.status === 'completed' && !resultGroups.length) {
      const emptyScorecard = node('div', 'legacy-scorecard-empty');
      emptyScorecard.append(node('small', 'legacy-result-format', 'Scorecard'));
      emptyScorecard.append(node('strong', '', 'Results not recorded'));
      emptyScorecard.append(node('span', 'legacy-result-points', 'Blue — - White —'));
      details.append(emptyScorecard);
    }
    for (const group of resultGroups) {
      const disclosure = node('details', 'legacy-result-group');
      disclosure.open = true;
      const groupSummary = node('summary');
      groupSummary.append(node('span', '', group.name));
      const groupMeta = group.hasPoints
        ? `Blue ${pointsText(group.bluePoints)} - White ${pointsText(group.whitePoints)}`
        : `${group.results.length} matches`;
      groupSummary.append(node('small', '', groupMeta));
      disclosure.append(groupSummary);
      const list = node('div', 'legacy-results');
      for (const result of group.results) {
        const row = node('article');
        const matchType = normalizeLegacyText(result.format_label || group.name);
        row.append(node('small', 'legacy-result-format', matchType));
        row.append(node('strong', '', legacyMatchupText(result, selected.edition_year)));
        row.append(node('span', '', legacyResultText(result, selected.edition_year)));
        row.append(node(
          'span',
          'legacy-result-points',
          `Blue ${pointsText(result.cardinal_points)} - White ${pointsText(result.silver_points)}`,
        ));
        list.append(row);
      }
      disclosure.append(list);
      details.append(disclosure);
    }

    onSelect(selected);
  }

  const buttons = [];
  for (const [index, edition] of archive.entries()) {
    const button = node('button', '', String(edition.edition_year));
    button.type = 'button';
    button.id = `legacy-tab-${edition.edition_year}`;
    button.dataset.year = String(edition.edition_year);
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', panel.id);
    button.append(node('small', '', edition.venue));
    button.addEventListener('click', () => {
      selected = edition;
      renderSelected();
    });
    button.addEventListener('keydown', event => {
      let nextIndex;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % archive.length;
      if (event.key === 'ArrowLeft') nextIndex = (index - 1 + archive.length) % archive.length;
      if (event.key === 'Home') nextIndex = 0;
      if (event.key === 'End') nextIndex = archive.length - 1;
      if (nextIndex === undefined) return;
      event.preventDefault();
      selected = archive[nextIndex];
      renderSelected();
      buttons[nextIndex].focus();
    });
    buttons.push(button);
    timeline.append(button);
  }
  renderSelected();
}