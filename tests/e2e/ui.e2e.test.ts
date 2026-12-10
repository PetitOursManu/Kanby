/**
 * End-to-end UI suite: drives a real Chromium against a running Kanby.
 *
 *   KANBY_TEST_URL=http://localhost:3005 DATABASE_URL=… JWT_SECRET=… npm run test:e2e
 *
 * Needs the `playwright` package and its Chromium (npx playwright install chromium).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { BASE, prisma, createUser, createBoard, createCard, addMember, api, cardOrder, type TestUser } from "../api/helpers";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright") as typeof import("playwright");

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await prisma.$disconnect();
});

/** A browser context already signed in as `user`. */
async function signedIn(user: TestUser, opts: Parameters<Browser["newContext"]>[0] = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, ...opts });
  const [name, value] = user.cookie.split("=");
  await ctx.addCookies([{ name, value, url: BASE }]);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

/** Drag an element onto another with real mouse moves (dnd-kit needs intermediate moves). */
async function drag(page: Page, from: string, to: string, opts: { below?: boolean } = {}) {
  const a = (await page.locator(from).boundingBox())!;
  const b = (await page.locator(to).boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2 + 8, { steps: 4 });
  const ty = opts.below ? b.y + b.height * 0.8 : b.y + b.height * 0.2;
  await page.mouse.move(b.x + b.width / 2, ty, { steps: 15 });
  await page.waitForTimeout(150);
  await page.mouse.move(b.x + b.width / 2, ty + 2, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(600);
}

const cardSel = (title: string) => `[data-card-id]:has-text("${title}")`;
/** Unique suffix so names never collide with earlier runs in the same database. */
const RUN = Math.random().toString(36).slice(2, 7);

describe("authentication", () => {
  it("shows an error on a wrong password and signs in with the right one", async () => {
    const u = await createUser();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(BASE + "/login");
    await page.fill("#email", u.email);
    await page.fill("#password", "wrong-password");
    await page.click("button[type=submit]");
    const alert = page.locator("form p[role=alert]");
    await alert.waitFor();
    expect(await alert.textContent()).toMatch(/Identifiants invalides|Invalid credentials/);
    await page.fill("#password", u.password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/boards");
    await ctx.close();
  });

  it("never redirects to another site after login (?next=)", async () => {
    const u = await createUser();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(BASE + "/login?next=https://evil.example/steal");
    await page.fill("#email", u.email);
    await page.fill("#password", u.password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/boards");
    expect(new URL(page.url()).host).toBe(new URL(BASE).host);
    await ctx.close();
  });

  it("forces a password change, then lets the user in", async () => {
    const u = await createUser({ mustChangePwd: true });
    const { ctx, page } = await signedIn(u);
    await page.goto(BASE + "/boards");
    await page.waitForURL("**/profile?mustChange=1");
    await page.fill("#current-password", u.password);
    await page.fill("#new-password", "brand-new-password");
    await page.fill("#confirm-password", "brand-new-password");
    await page.getByRole("button", { name: /Changer le mot de passe|Change password/ }).click();
    await page.waitForURL("**/boards");
    await ctx.close();
  });

  it("switches the language from the login page", async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(BASE + "/login");
    await page.getByRole("radio", { name: "en" }).click();
    await page.waitForLoadState("load");
    expect(await page.locator("h1").textContent()).toMatch(/Sign in|Log in|Connexion/);
    await ctx.close();
  });
});

describe("boards and cards", () => {
  it("creates a board from the UI with three default columns", async () => {
    const u = await createUser();
    const { ctx, page, errors } = await signedIn(u);
    await page.goto(BASE + "/boards");
    await page.getByRole("button", { name: /Nouveau tableau|New board|Créer un tableau/ }).first().click();
    await page.fill("#board-name", "Mon projet");
    await page.locator("[role=dialog] button[type=submit]").click();
    await page.waitForURL(/\/boards\/[a-z0-9]+$/);
    expect(await page.locator("section[id^=col-]").count()).toBe(3);
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("adds several cards in a row with the composer (Enter keeps it open)", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    const { ctx, page } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    const col = page.locator(`#col-${columns[0].id}`);
    await col.getByRole("button", { name: /Ajouter une tâche|Add a task/ }).click();
    const box = col.locator("textarea");
    await box.fill("Première");
    await box.press("Enter");
    await col.locator(cardSel("Première")).waitFor();
    await box.fill("Deuxième");
    await box.press("Enter");
    await col.locator(cardSel("Deuxième")).waitFor();
    expect(await cardOrder(columns[0].id)).toEqual(["Première", "Deuxième"]);
    await ctx.close();
  });

  it("reorders cards inside a column with the mouse and keeps the order after reload", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    for (const t of ["A", "B", "C"]) await createCard(u, columns[0].id, t);
    const { ctx, page, errors } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await drag(page, cardSel("C"), cardSel("A"));
    expect(await cardOrder(columns[0].id)).toEqual(["C", "A", "B"]);
    await page.reload();
    const titles = await page.locator(`#col-${columns[0].id} [data-card-id]`).allTextContents();
    expect(titles.map((x) => x.trim())).toEqual(["C", "A", "B"]);
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("moves a card to Done: struck through, completed in the database", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    const card = await createCard(u, columns[0].id, "Finir le rapport");
    await createCard(u, columns[2].id, "Déjà fait");
    const { ctx, page } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await drag(page, cardSel("Finir le rapport"), cardSel("Déjà fait"), { below: true });
    const db = await prisma.card.findUnique({ where: { id: card.id } });
    expect(db?.columnId).toBe(columns[2].id);
    expect(db?.completedAt).not.toBeNull();
    expect(await page.locator(`#col-${columns[2].id} ${cardSel("Finir le rapport")} .line-through`).count()).toBe(1);
    await ctx.close();
  });

  it("edits a card in the modal and the board updates without reload", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    await createCard(u, columns[0].id, "Ancien titre");
    await createCard(u, columns[0].id, "Autre");
    const { ctx, page, errors } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.locator(cardSel("Ancien titre")).click();
    const dialog = page.getByRole("dialog");
    const title = dialog.getByLabel(/Titre de la carte|Card title/);
    await title.fill("Nouveau titre");
    await title.press("Enter");
    await dialog.getByLabel(/Ajouter une sous-tâche|Add a sub-task/).fill("Étape 1");
    await dialog.getByLabel(/Ajouter une sous-tâche|Add a sub-task/).press("Enter");
    await dialog.getByRole("checkbox", { name: "Étape 1" }).check();
    await dialog.getByLabel(/Écrire un commentaire|Write a comment/).fill("Bonjour");
    await dialog.getByRole("button", { name: /Envoyer|Send/ }).click();
    await dialog.getByText("Bonjour").waitFor();
    await dialog.getByRole("button", { name: /Nouvelle étiquette|New label/ }).click();
    await dialog.getByLabel(/Nom de l'étiquette|Label name/).fill("Urgent");
    await dialog.getByRole("button", { name: /^Créer$|^Create$/ }).click();
    await dialog.locator("[aria-pressed=true]", { hasText: "Urgent" }).waitFor();
    await page.keyboard.press("Escape");
    const card = page.locator(cardSel("Nouveau titre"));
    await card.waitFor();
    expect(await card.textContent()).toContain("1/1");
    expect(await card.textContent()).toContain("Urgent");
    // The card stayed in place (first of its column).
    const titles = await page.locator(`#col-${columns[0].id} [data-card-id] p`).allTextContents();
    expect(titles[0]).toBe("Nouveau titre");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("one-line prose fields are textareas (for spell checkers) that still act like inputs", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    await createCard(u, columns[0].id, "Carte");
    const { ctx, page, errors } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.locator(cardSel("Carte")).click();
    const dialog = page.getByRole("dialog");
    const field = dialog.getByLabel(/Ajouter une sous-tâche|Add a sub-task/);
    expect(await field.evaluate((e) => e.tagName)).toBe("TEXTAREA");
    const items = dialog.getByRole("checkbox");
    // Enter on an empty field submits nothing, as with a disabled submit button.
    await field.press("Enter");
    await page.waitForTimeout(300);
    expect(await items.count()).toBe(0);
    // Pasted line breaks become spaces; Enter adds the item and never inserts a line break.
    await field.fill("Ligne 1\nLigne 2");
    expect(await field.inputValue()).toBe("Ligne 1 Ligne 2");
    await field.press("Enter");
    await dialog.getByRole("checkbox", { name: "Ligne 1 Ligne 2" }).waitFor();
    expect(await field.inputValue()).toBe("");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("opens a card from a ?card= link and from the keyboard", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    const c = await createCard(u, columns[0].id, "Lien direct");
    const { ctx, page } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}?card=${c.id}`);
    await page.getByRole("dialog").getByLabel(/Titre de la carte|Card title/).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(cardSel("Lien direct")).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByLabel(/Titre de la carte|Card title/).waitFor();
    await ctx.close();
  });

  it("manages columns: add, rename, change type, delete with confirmation", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    await createCard(u, columns[0].id, "Carte");
    const { ctx, page } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.getByRole("button", { name: /Ajouter une colonne|Add a column/ }).click();
    await page.fill("#name-dialog-input", "Bloqué");
    await page.getByRole("dialog").locator("button[type=submit]").click();
    await page.locator("section[aria-label=Bloqué]").waitFor();
    // Rename the first column through its menu.
    await page.locator(`#col-${columns[0].id}`).getByRole("button", { name: /Options de la colonne|Options for column/ }).click();
    await page.getByRole("menuitem", { name: /Renommer|Rename/ }).click();
    const input = page.locator(`#col-${columns[0].id} textarea`);
    await input.fill("Idées");
    await input.press("Enter");
    await page.waitForTimeout(300);
    expect((await prisma.column.findUnique({ where: { id: columns[0].id } }))?.name).toBe("Idées");
    // Make it a Done column.
    await page.locator(`#col-${columns[0].id}`).getByRole("button", { name: /Options de la colonne|Options for column/ }).click();
    await page.getByRole("menuitemradio", { name: /Terminé|Done/ }).click();
    await page.waitForTimeout(300);
    expect((await prisma.card.findFirst({ where: { columnId: columns[0].id } }))?.completedAt).not.toBeNull();
    // Delete it.
    await page.locator(`#col-${columns[0].id}`).getByRole("button", { name: /Options de la colonne|Options for column/ }).click();
    await page.getByRole("menuitem", { name: /Supprimer la colonne|Delete column/ }).click();
    // The column disappears at once (optimistic UI): wait for the server too.
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/columns/${columns[0].id}`) && r.request().method() === "DELETE"),
      page.getByRole("dialog").getByRole("button", { name: /Supprimer la colonne|Delete column/ }).click(),
    ]);
    await page.locator(`#col-${columns[0].id}`).waitFor({ state: "detached" });
    expect(await prisma.column.findUnique({ where: { id: columns[0].id } })).toBeNull();
    await ctx.close();
  });

  it("filters cards and disables dragging while filtering", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    await createCard(u, columns[0].id, "Acheter du pain");
    await createCard(u, columns[0].id, "Réparer le vélo");
    const { ctx, page } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.keyboard.press("/");
    await page.keyboard.type("pain");
    expect(await page.locator("[data-card-id]").count()).toBe(1);
    await page.getByRole("status").filter({ hasText: /glisser|drag/ }).waitFor();
    await page.keyboard.press("Escape");
    expect(await page.locator("[data-card-id]").count()).toBe(2);
    await ctx.close();
  });

  it("members: owner invites, the member sees the board and notifications work", async () => {
    const owner = await createUser({ name: `Alice ${RUN}` });
    const member = await createUser({ name: `Bob ${RUN}` });
    const { board, columns } = await createBoard(owner, "TEAM", "Équipe");
    const card = await createCard(owner, columns[0].id, "Tâche partagée");
    const { ctx, page } = await signedIn(owner);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.getByRole("button", { name: /^Inviter$|^Invite$/ }).click();
    await page.fill("#member-search", `Bob ${RUN}`);
    await page.getByRole("dialog").getByRole("button", { name: /^Inviter$|^Invite$/ }).click();
    await page.getByRole("dialog").getByText(/Ajouté|Added/).waitFor();
    await page.keyboard.press("Escape");
    // The member comments → the owner gets a notification.
    await api("/api/comments", { as: member, body: { cardId: card.id, text: "Je prends !" } });
    await page.reload();
    const bell = page.getByRole("button", { name: /Notifications, 1 non lue|Notifications, 1 unread/ });
    await bell.click();
    await page.getByText(new RegExp(`Bob ${RUN} (a commenté|commented)`)).waitFor();
    await page.getByRole("button", { name: /Tout marquer comme lu|Mark all as read/ }).click();
    await page.waitForTimeout(300);
    expect((await api("/api/notifications", { as: owner })).json.unreadCount).toBe(0);
    await ctx.close();
  });
});

describe("appearance", () => {
  it("switches to dark mode and remembers it", async () => {
    const u = await createUser();
    const { ctx, page } = await signedIn(u, { colorScheme: "light" });
    await page.goto(BASE + "/boards");
    await page.getByRole("radio", { name: /Sombre|Dark/ }).first().click();
    expect(await page.locator("html").getAttribute("class")).toContain("dark");
    await page.reload();
    expect(await page.locator("html").getAttribute("class")).toContain("dark");
    await page.getByRole("radio", { name: /Clair|Light/ }).first().click();
    expect(await page.locator("html").getAttribute("class")).not.toContain("dark");
    await ctx.close();
  });

  it("works on a phone: no page-level horizontal scroll, drawer menu, scrollable card modal", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u, "TEAM");
    const c = await createCard(u, columns[0].id, "Sur mobile");
    for (let i = 0; i < 25; i++) await api("/api/checklist", { as: u, body: { cardId: c.id, text: `Point ${i}` } });
    const { ctx, page, errors } = await signedIn(u, { ...devices["iPhone 13"] });
    await page.goto(`${BASE}/boards/${board.id}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: /Ouvrir le menu|Open menu/ }).tap();
    await page.getByRole("dialog", { name: /Navigation principale|Main navigation/ }).waitFor();
    await page.getByRole("button", { name: /Fermer|Close/ }).first().tap();
    await page.locator(cardSel("Sur mobile")).tap();
    const scroller = page.locator("[role=dialog] .overflow-y-auto").first();
    await scroller.waitFor();
    const canScroll = await scroller.evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(canScroll).toBe(true);
    await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.getByRole("button", { name: /Supprimer la carte|Delete card/ }).waitFor();
    expect(errors).toEqual([]);
    await ctx.close();
  });
});

describe("admin", () => {
  it("resets a user's password from the admin page", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const target = await createUser({ name: `Zed ${RUN}` });
    const { ctx, page } = await signedIn(admin);
    await page.goto(BASE + "/admin");
    await page.getByLabel(/Rechercher un utilisateur|Search users/).fill(`Zed ${RUN}`);
    await page.getByRole("button", { name: new RegExp(`(Actions pour|Actions for) Zed ${RUN}`) }).click();
    await page.getByRole("menuitem", { name: /Réinitialiser le mot de passe|Reset password/ }).click();
    await page.fill("#reset-password", "temp-password-1");
    await page.getByRole("dialog").locator("button[type=submit]").click();
    await page.getByRole("status").filter({ hasText: `Zed ${RUN}` }).waitFor();
    expect((await prisma.user.findUnique({ where: { id: target.id } }))?.mustChangePwd).toBe(true);
    await ctx.close();
  });

  it("admins open other people's boards read-only", async () => {
    const owner = await createUser();
    const admin = await createUser({ role: "ADMIN" });
    const { board, columns } = await createBoard(owner);
    await createCard(owner, columns[0].id, "Privé");
    const { ctx, page } = await signedIn(admin);
    await page.goto(`${BASE}/boards/${board.id}`);
    await page.getByText(/Lecture seule|Read-only/).waitFor();
    expect(await page.getByRole("button", { name: /Ajouter une tâche|Add a task/ }).count()).toBe(0);
    await ctx.close();
  });
});

describe("admin settings", () => {
  it("closes and reopens public sign-up from the admin page", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const { ctx, page } = await signedIn(admin);
    try {
      await page.goto(BASE + "/admin");
      await page.getByRole("tab", { name: /Réglages|Settings/ }).click();
      const toggle = page.getByRole("switch", { name: /Inscriptions publiques|Public sign-up/ });
      if ((await toggle.getAttribute("aria-checked")) === "false") {
        await toggle.click();
        await page.waitForTimeout(300);
      }
      await toggle.click();
      await page.waitForFunction(() => document.querySelector("[role=switch]")?.getAttribute("aria-checked") === "false");
      const visitor = await browser.newContext();
      const p2 = await visitor.newPage();
      await p2.goto(BASE + "/register");
      await p2.getByText(/Les inscriptions sont fermées|Sign-ups are closed/).waitFor();
      await p2.goto(BASE + "/login");
      expect(await p2.locator('a[href="/register"]').count()).toBe(0);
      await visitor.close();
      await toggle.click();
      await page.waitForFunction(() => document.querySelector("[role=switch]")?.getAttribute("aria-checked") === "true");
    } finally {
      await api("/api/admin/settings", { as: admin, method: "PATCH", body: { allowRegistration: true } });
      await ctx.close();
    }
  });
});

describe("text formatting", () => {
  it("bold, italic and underline in the description and comments, kept as text with markers", async () => {
    const u = await createUser();
    const { board, columns } = await createBoard(u);
    const c = await createCard(u, columns[0].id, "Mise en forme");
    const { ctx, page, errors } = await signedIn(u);
    await page.goto(`${BASE}/boards/${board.id}?card=${c.id}`);
    const dialog = page.getByRole("dialog");
    const desc = dialog.getByRole("textbox", { name: "Description" });
    await desc.click();
    await page.keyboard.type("Bonjour ");
    await page.keyboard.press("Control+b");
    await page.keyboard.type("gras");
    await page.keyboard.press("Control+b");
    await page.keyboard.type(" et ");
    await dialog.getByRole("button", { name: /^(Italique|Italic)$/ }).first().click();
    await page.keyboard.type("penché");
    await dialog.getByRole("button", { name: /^(Italique|Italic)$/ }).first().click();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+u");
    await page.keyboard.type("souligné");
    await page.keyboard.press("Control+u");
    await page.keyboard.type(" 2*3");
    // Leaving the field saves it.
    await dialog.getByLabel(/Titre de la carte|Card title/).click();
    const expected = "Bonjour **gras** et *penché*\n__souligné__ 2\\*3";
    await vi.waitFor(async () => expect((await prisma.card.findUnique({ where: { id: c.id } }))?.description).toBe(expected), { timeout: 5000 });

    // Pasted text comes in without its styles.
    await desc.click();
    await page.keyboard.press("End");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData("text/html", "<b style='color:red'>HTML</b><img src=x>");
      dt.setData("text/plain", " collé");
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    expect(await desc.locator("img").count()).toBe(0);

    // Shown formatted after a reload.
    await page.reload();
    const again = page.getByRole("dialog").getByRole("textbox", { name: "Description" });
    await again.locator("b", { hasText: "gras" }).waitFor();
    await again.locator("i", { hasText: "penché" }).waitFor();
    await again.locator("u", { hasText: "souligné" }).waitFor();

    // Comments.
    const comment = page.getByRole("dialog").getByRole("textbox", { name: /Écrire un commentaire|Write a comment/ });
    await comment.click();
    await page.keyboard.type("Salut ");
    await page.keyboard.press("Control+b");
    await page.keyboard.type("toi");
    await page.getByRole("dialog").getByRole("button", { name: /^(Envoyer|Send)$/ }).click();
    await page.getByRole("dialog").locator("li strong", { hasText: "toi" }).waitFor();
    const saved = await prisma.comment.findFirst({ where: { cardId: c.id } });
    expect(saved?.text).toBe("Salut **toi**");
    expect(await comment.textContent()).toBe("");
    expect(errors).toEqual([]);
    await ctx.close();
  });
});

describe("AI assistant inside a task", () => {
  it("opens from the task, knows the open task, and Escape only closes the assistant", async () => {
    const before = await prisma.aiSettings.findUnique({ where: { id: 1 } });
    await prisma.aiSettings.upsert({
      where: { id: 1 },
      create: { id: 1, enabled: true, access: "all", provider: "ollama", models: { ollama: "test-model" } },
      update: { enabled: true, access: "all", provider: "ollama", models: { ollama: "test-model" } },
    });
    const u = await createUser();
    const { ctx, page, errors } = await signedIn(u);
    try {
      const { board, columns } = await createBoard(u);
      const c = await createCard(u, columns[0].id, "Préparer la salle");
      const sent: any[] = [];
      await page.route("**/api/ai/chat", async (route) => {
        sent.push(route.request().postDataJSON());
        await route.fulfill({
          json: { reply: "Je regarde **cette tâche**.", actions: [], confirmations: [], reveals: [], navigate: null, changed: false },
        });
      });
      await page.goto(`${BASE}/boards/${board.id}?card=${c.id}`);
      await page.getByRole("button", { name: /Demander à l.assistant|Ask the assistant/ }).click();
      const panel = page.locator("div[data-above-modals]");
      await panel.getByText(/Tâche ouverte : Préparer la salle|Open task: Préparer la salle/).waitFor();
      await panel.getByRole("button", { name: /Résume cette tâche|Summarize this task/ }).waitFor();
      const input = panel.getByRole("textbox");
      expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(80);
      await input.fill("Qu'est-ce qu'il reste à faire ?");
      await input.press("Enter");
      await panel.locator("strong", { hasText: "cette tâche" }).waitFor();
      expect(sent[0].context).toMatchObject({ boardId: board.id, cardId: c.id });
      // Escape in the assistant closes the assistant, not the task.
      await input.press("Escape");
      await panel.waitFor({ state: "detached" });
      await page.getByRole("dialog").getByLabel(/Titre de la carte|Card title/).waitFor();
      // The round assistant button stays above the open task: a click reaches it (it is not under the backdrop).
      await page.locator("button[data-above-modals]").click();
      await panel.getByRole("textbox").fill("Et ensuite ?");
      await panel.getByRole("textbox").press("Enter");
      await panel.locator("strong", { hasText: "cette tâche" }).nth(1).waitFor();
      expect(sent).toHaveLength(2);
      expect(sent[1].context).toMatchObject({ boardId: board.id, cardId: c.id });
      // Each message says which task it was about.
      expect(await panel.getByText(/À propos de : Préparer la salle|About: Préparer la salle/).count()).toBe(2);
      // The task is still open behind it.
      await page.getByRole("dialog").getByLabel(/Titre de la carte|Card title/).waitFor();
      expect(errors).toEqual([]);
    } finally {
      if (before) await prisma.aiSettings.update({ where: { id: 1 }, data: before as any });
      else await prisma.aiSettings.delete({ where: { id: 1 } });
      await ctx.close();
    }
  });
});

// Keep the member helper referenced for future tests.
void addMember;
