const tools = [
  ['members', 'Members', '#membershipManagement'],
  ['matches', 'Match planning', '#matchPlanForm'],
  ['scramble', 'Texas Scramble', '#texasScrambleForm'],
  ['scorecards', 'Scorecards', '.admin-panel #resultFinalizationForm, .admin-panel #resultMatch'],
  ['completion', 'Tournament completion', '#tournamentCompletionForm'],
  ['rules', 'Rules', '#ruleForm'],
  ['commentary', 'Commentary', '#commentarySettingsForm'],
  ['legacy', 'Past Trips', '.legacy-workspace'],
  ['courses', 'Courses', '#courseForm'],
  ['draft', 'Captain draft', '[data-competition-admin="draft"]'],
  ['pairs', '2v2 Scramble', '[data-competition-admin="pairs"]'],
  ['skills', 'Skills contests', '[data-competition-admin="skills"]'],
  ['friday', 'Build Friday pairings', '[data-competition-admin="friday"]'],
  ['attention', 'Needs attention', '[data-competition-admin="attention"]'],
];

const menus = new Map([
  ['home', { title: 'Tournament Admin', items: [
    ['scorecards', 'Scorecards', 'Review a round or correct a submitted hole.'],
    ['players', 'Players & teams', 'Membership requests, team roster and handicaps.'],
    ['rounds', 'Rounds & pairings', 'Match formats, playing groups, courses and tees.'],
    ['tournament', 'Tournament tools', 'Publish pairings, go live, manage rules and results.'],
  ] }],
  ['players', { title: 'Players & teams', items: [
    ['requests', 'Membership requests', 'Review pending players.'],
    ['roster', 'Team roster', 'Edit a player’s team, handicap or role.'],
    ['draft', 'Captain draft', 'Set up the draft and follow the picks.'],
  ] }],
  ['rounds', { title: 'Rounds & pairings', items: [
    ['matches', 'Match plans & pairings', 'Set the format, hole ranges and opponents.'],
    ['friday', 'Build Friday pairings', 'Review the full Friday tee sheet before publishing it.'],
    ['scramble', 'Texas Scramble lineups', 'Set tee groups and shared scoring rules.'],
    ['pairs', '2v2 Scramble', 'Play another pair for points on each nine.'],
    ['courses', 'Courses & tees', 'Manage tees, ratings and hole details.'],
  ] }],
  ['tournament', { title: 'Tournament tools', items: [
    ['attention', 'Needs attention', 'Open a missing handicap, unfinished card or unconfirmed contest.'],
    ['skills', 'Skills contests', 'Record winners and Cup points for Long Drive and The Cradle.'],
    ['rules', 'Playing rules', 'Edit the rules shown to players.'],
    ['commentary', 'Match commentary', 'Manage recaps and commentary settings.'],
    ['legacy', 'Past Trips', 'Edit an edition, result or photo.'],
    ['completion', 'Finish tournament', 'Review the results before publishing.'],
  ] }],
]);

const initialEdition = new URL(location.href).searchParams.get('edition');
function linkUrl(route) {
  const url = new URL(location.href);
  // A named card or person belongs only to the route from which it was opened.
  for (const key of ['member','pair','nine','contest','match']) url.searchParams.delete(key);
  // Global tools have no tournament selector. A planner already open in an unscoped
  // document keeps its own edition and draft when returning from a checklist item.
  if (['all','legacy','courses'].includes(route) || (!initialEdition && ['matches','scramble','rules','commentary'].includes(route))) url.searchParams.delete('edition');
  else if (initialEdition) url.searchParams.set('edition',initialEdition);
  if (route === 'home') url.searchParams.delete('tool');
  else url.searchParams.set('tool', route);
  return url;
}

function menuLink([id, name, description]) {
  const link = document.createElement('a');
  link.className = 'admin-section-link';
  link.dataset.adminRoute = id;
  link.href = linkUrl(id).href;
  const copy = document.createElement('span');
  const title = document.createElement('strong');
  const detail = document.createElement('small');
  title.id = `admin-route-title-${id}`;
  detail.id = `admin-route-description-${id}`;
  title.textContent = name;
  detail.textContent = description;
  if (id === 'players' || id === 'requests') {
    const count = document.createElement('span');
    count.className = 'admin-pending-count';
    detail.prepend(count);
  }
  link.setAttribute('aria-labelledby', title.id);
  link.setAttribute('aria-describedby', detail.id);
  copy.append(title, detail);
  const arrow = document.createElement('span');
  arrow.className = 'admin-route-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '›';
  link.append(copy, arrow);
  return link;
}

function mountAdminWorkspaces(root) {
  if (!root) return;
  const chooser = document.createElement('select');
  chooser.id = 'adminTool';
  const panels = new Map();
  for (const [value, label, anchor] of tools) {
    const panel = root.querySelector(anchor)?.closest('.admin-panel');
    if (!panel) return; // Fall back to all original panels rather than strand a workspace.
    panels.set(value, panel);
    chooser.add(new Option(label, value));
  }
  const membershipParts = new Map([['requests', '#pendingMembers'], ['roster', '#activeMembers']].map(([id, selector]) => [id, root.querySelector(selector)?.closest('section')]));
  if ([...membershipParts.values()].some(part => !part)) return;
  chooser.add(new Option('Membership requests', 'requests'));
  chooser.add(new Option('Team roster', 'roster'));
  chooser.add(new Option('All tools', 'all'));
  const parents = new Map([['members', 'players'], ['all', 'home']]);
  for (const [parent, { items }] of menus) for (const [child] of items) parents.set(child, parent);
  const routeFromUrl = () => {
    const id = new URL(location.href).searchParams.get('tool');
    return menus.has(id) || parents.has(id) ? id : 'home';
  };

  const shell = document.createElement('div');
  shell.id = 'adminWorkspaceNav';
  const bar = document.createElement('div');
  bar.className = 'admin-nav-toolbar';
  const back = document.createElement('a');
  back.id = 'adminBack';
  const label = document.createElement('label');
  label.className = 'admin-tool-picker';
  label.htmlFor = chooser.id;
  label.textContent = 'Admin tool';
  label.append(chooser);
  bar.append(back, label);
  const menu = document.createElement('section');
  menu.className = 'admin-menu';
  const heading = document.createElement('h1');
  heading.id = 'adminMenuHeading';
  heading.tabIndex = -1;
  const list = document.createElement('nav');
  list.id = 'adminSectionLinks';
  const attention = document.createElement('a');
  attention.className='button admin-attention-link'; attention.dataset.adminRoute='attention';
  attention.href=linkUrl('attention').href; attention.textContent='Needs attention';
  menu.append(heading, list, attention);
  const editionLabel=document.createElement('p');
  editionLabel.id='adminEditionScope'; editionLabel.className='eyebrow'; editionLabel.hidden=true;
  shell.append(editionLabel, bar, menu);
  root.prepend(shell); // The original authenticated Admin gate controls this whole subtree.
  const grid = panels.get('rules').closest('.admin-grid');
  const activation = root.querySelector('#tournamentActivation');
  const checklist = root.querySelector('[data-competition-slot="attention"]');
  let current;
  const pending = root.querySelector('#pendingMembers');
  function updatePendingCount() {
    const badge = list.querySelector('.admin-pending-count');
    if (!badge || menu.hidden) return;
    const n = pending.querySelectorAll(':scope > .membership-card').length;
    badge.textContent = n ? `${n} pending ${n === 1 ? 'request' : 'requests'} · ` : '';
  }
  // Reuse the authorized roster already rendered. Do not fetch member details for the home screen.
  new MutationObserver(updatePendingCount).observe(pending, { childList: true });

  function show(route, focus = false) {
    const previous = current;
    current = route;
    const group = menus.get(route);
    const selectedPanel = membershipParts.has(route) ? 'members' : route;
    for (const [id, panel] of panels) panel.classList.toggle('admin-workspace-hidden', route !== 'all' && id !== selectedPanel);
    for (const [id, part] of membershipParts) part.classList.toggle('admin-workspace-hidden', membershipParts.has(route) && route !== id);
    if (grid) {
      const single = grid.contains(panels.get(selectedPanel) ?? null);
      grid.classList.toggle('admin-workspace-hidden', route !== 'all' && !single);
      grid.classList.toggle('admin-workspace-single', single);
    }
    root.dataset.adminRoute = route;
    menu.hidden = !group;
    // One control and one pending decision, whether opened from Tools or the checklist.
    if (activation && (route === 'tournament' || route === 'attention')) {
      (route === 'tournament' ? list : checklist).before(activation);
    }
    bar.hidden = route === 'home';
    label.hidden = Boolean(group);
    attention.hidden = route !== 'home';
    attention.href = linkUrl('attention').href;
    const parent = history.state?.adminChecklist ? 'attention' : route==='attention' && history.state?.adminFrom==='home' ? 'home' : parents.get(route) || 'home';
    back.href = linkUrl(parent).href;
    back.dataset.adminRoute = parent;
    back.textContent = `‹ Back to ${parent === 'home' ? 'Admin' : parent === 'attention' ? 'Needs attention' : menus.get(parent).title}`;
    if (group) {
      heading.textContent = group.title;
      list.setAttribute('aria-label', route === 'home' ? 'Admin sections' : group.title);
      list.replaceChildren(...group.items.map(menuLink));
      updatePendingCount();
    } else chooser.value = route;
    const focusRoute = () => {
      if (!focus || root.hidden) return;
      const returnedLink = group && ([...list.children].find(link => link.dataset.adminRoute === previous)
        || (route==='home' && previous==='attention' && attention));
      const destination = group ? returnedLink || heading : route === 'scorecards' ? root.querySelector('#resultMatch') : back;
      destination.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    };
    if (root.dispatchEvent(new CustomEvent('hereford:admin-route', {cancelable:true,detail:{focusRoute}}))) focusRoute();
  }

  show(routeFromUrl());
  function navigate(route, focus, url = linkUrl(route), checklist = false) {
    if (url.href === location.href) return;
    if (checklist) history.replaceState({...history.state, adminReturnLink:url.href}, '');
    history.pushState({ adminFrom: current, adminChecklist: checklist }, '', url);
    show(route, focus);
  }
  root.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || url.pathname !== location.pathname || (!link.dataset.adminRoute && !url.searchParams.has('tool'))) return;
    event.preventDefault();
    const route = link.dataset.adminRoute || url.searchParams.get('tool');
    // Go up within Admin even when the user arrived on a direct tool bookmark.
    if (link === back && history.state?.adminFrom === route) history.back();
    else navigate(route, true, url, current === 'attention' && link.hasAttribute('data-attention-link'));
  });
  chooser.addEventListener('change', () => {
    navigate(chooser.value, false); // Keep keyboard focus on the native quick switcher.
  });
  let waitingForDialog;
  function restoreFromHistory() {
    const route = routeFromUrl();
    const dialog = document.querySelector('dialog[open]');
    if (dialog) {
      // Keep the sheet, its draft and its scorecard together. Wait for the user
      // to close it (or for an in-flight save to finish); never submit or cancel here.
      if (!waitingForDialog) {
        waitingForDialog = new MutationObserver(() => {
          if (dialog.isConnected && dialog.hasAttribute('open')) return;
          waitingForDialog.disconnect();
          waitingForDialog = null;
          restoreFromHistory();
        });
        waitingForDialog.observe(dialog, { attributes: true, attributeFilter: ['open'] });
        waitingForDialog.observe(dialog.parentElement, { childList: true });
      }
      return;
    }
    show(route, true);
  }
  // Chrome may restore fragment focus after popstate. Read the latest URL and
  // focus its destination after traversal, not in the middle of the event.
  window.addEventListener('popstate', () => setTimeout(restoreFromHistory, 0));
}

mountAdminWorkspaces(document.querySelector('#adminContent'));
