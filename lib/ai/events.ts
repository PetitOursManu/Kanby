/** Fired in the browser after the AI agent changed something: pages that keep their own copy of the data reload it. */
export const KANBY_REFRESH_EVENT = "kanby:refresh";

/** Fired in the browser when a task is opened, renamed or closed, so the AI assistant knows which one is open. */
export const KANBY_OPEN_CARD_EVENT = "kanby:open-card";

export type OpenCard = { id: string; boardId: string; title: string };

let openCard: OpenCard | null = null;

/** The task open on screen, if any. */
export function getOpenCard(): OpenCard | null {
  return openCard;
}

export function setOpenCard(card: OpenCard | null) {
  if (openCard?.id === card?.id && openCard?.title === card?.title && openCard?.boardId === card?.boardId) return;
  openCard = card;
  window.dispatchEvent(new Event(KANBY_OPEN_CARD_EVENT));
}

/** Ask the AI assistant window to open (e.g. from the "Ask the assistant" button of a task). */
export const KANBY_OPEN_ASSISTANT_EVENT = "kanby:open-assistant";
/** Fired when the assistant appears or goes away (it only exists when an administrator turned it on). */
export const KANBY_ASSISTANT_EVENT = "kanby:assistant";

let assistantName: string | null = null;

export function getAssistantName(): string | null {
  return assistantName;
}

export function setAssistantName(name: string | null) {
  if (assistantName === name) return;
  assistantName = name;
  window.dispatchEvent(new Event(KANBY_ASSISTANT_EVENT));
}

export function openAssistant() {
  window.dispatchEvent(new Event(KANBY_OPEN_ASSISTANT_EVENT));
}
