// Database and roster strings are always text, never HTML.
export function el(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}
export function button(text, action, onclick) {
  const b = el('button', text, { type: 'button', 'data-pair-action': action });
  b.addEventListener('click', onclick);
  return b;
}
export function field(text, control) {
  const label = el('label'); label.append(el('span',text), ' ', control); return label;
}
export function select(name, placeholder) {
  const control = el('select', null, { name, required: '' });
  if (placeholder) control.add(new Option(placeholder, ''));
  return control;
}
export const sideName = side => side === 'cardinal' ? 'Blue' : 'White';
export const nineName = nine => nine === 1 ? 'Front 9' : 'Back 9';
export const pairNames = (card, side) => card.roster.filter(p => p.side === side).map(p => p.name).join(' & ');
