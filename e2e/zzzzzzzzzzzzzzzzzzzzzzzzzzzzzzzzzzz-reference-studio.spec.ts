import { expect, test, type Page } from "@playwright/test";
import { busyFixturePng, portraitFixturePng } from "../src/generation/matting/fixture";
import { readImageSize, readJpegOrientation } from "../src/lib/image-size";

/**
 * The Reference Studio on its own memory server (memory-studio-isolated): one screen that turns a reference photograph
 * into production references, on the EXISTING Character / Location image pipeline.
 *
 * The free test models make a placeholder pattern, so these stories prove the WORKFLOW (what is sent, what is kept,
 * what is labelled, what is promoted), never the look of a picture. GPT Image is also listed, as a PAID worker-backed
 * model with an explicitly EMPTY key and no worker for it: it can be chosen and priced, and nothing can leave this
 * process. No story presses Generate with a paid model.
 *
 *   A  The Studio is in the navigation, opens on the first Character and offers every angle
 *   B  Add a photo → it is the starting image, kept as the original, with honest facts about the file
 *   C  3/4 view FROM the photo → what will be sent is shown → Generate (free) → a labelled, costed take beside its source
 *   D  A second angle → compare both beside what they started from
 *   E  Use as reference (the slot the take suggests) → the Character page shows it as a generated reference
 *   F  Reject a take with a reason → it leaves the starting images, stays in history → Restore
 *   G  Change an image (hair colour) → only the change is sent → a new image; the photo is untouched → Reuse settings
 *   H  A Location from words alone → Use as canonical location
 *   I  A paid model: its dollar price is shown before anything is made, the button carries it, quality moves it
 *   J  The Character page opens the Studio for that Character; a small photo is flagged
 *   K  Cut the person out of the photo with Prism's own free tool (original pixels) → Use as cutout
 *   L  The upload area: choose or drop several photos → each is listed with what will be sent → Upload → EVERY one
 *      is a starting image, shown together on the stage and sent together; a file that is not a picture never leaves
 *      the browser
 *   M  A photo too large for one upload, and one its camera stored turned, are added as copies that say so
 *   N  Photos added AFTER a picture was made: the stage opens on them, all selected; a take's own inputs are named as
 *      that take's; Generate (free) sends every selected photo, and the record lists each one
 *
 * This server states a 1 MB upload limit (PRISM_STUDIO_MAX_UPLOAD_BYTES), standing in for a host's small request cap.
 */
test.describe.configure({ mode: "serial" });

const P = "/projects/ojousama";
const STUDIO = `${P}/studio`;
const PAID_MODEL = "openai-image/gpt-image-2.5-flare";

const priced = async (page: Page) =>
  expect(page.getByTestId("studio-price")).toHaveAttribute("data-state", "ready", { timeout: 20_000 });

/** A Location of the page with no main view yet and more than one picture planned (unlocked first): its id. */
async function freshLocation(page: Page): Promise<string> {
  const all = page.locator('[data-testid="location-row"]');
  const open = all.filter({ has: page.locator("summary").getByText("open", { exact: true }) });
  const locked = all.filter({ hasNot: page.locator("summary").getByText("open", { exact: true }) });
  const rows = [
    ...Array.from({ length: await open.count() }, (_, i) => open.nth(i)),
    ...Array.from({ length: await locked.count() }, (_, i) => locked.nth(i)),
  ];
  for (const row of rows) {
    const missing = row.locator('[data-testid="location-set-view"][data-view="main"][data-state="missing"]');
    if (!(await missing.count()) || (await row.getByTestId("location-set-view").count()) < 2) continue;
    const id = (await row.getAttribute("id"))!.replace(/^location-/, "");
    // a closed row's buttons are hidden: open it to see whether it is locked
    await row.evaluate((el) => ((el as HTMLDetailsElement).open = true));
    const unlock = row.getByRole("button", { name: "Unlock location" });
    if (await unlock.count()) {
      await unlock.click();
      await expect(row.getByRole("button", { name: "Lock location" })).toBeVisible({ timeout: 30_000 });
      await expect(async () => {
        await page.goto(`/projects/ojousama/locations?open=${id}`);
        await expect(page.locator(`#location-${id}`).getByTestId("location-set-all")).toBeVisible({
          timeout: 1000,
        });
      }).toPass({ timeout: 30_000 });
    }
    return id;
  }
  throw new Error("No location without a main view");
}

/** The focused take is number `n` and finished. */
const finished = async (page: Page, n: number) => {
  const take = page.getByTestId("studio-take");
  await expect(take.locator("h2")).toContainText(`#${n} `, { timeout: 30_000 });
  await expect(take).toHaveAttribute("data-status", "succeeded", { timeout: 30_000 });
};

/** Makes sure a starting image is selected (a click on a selected one would take it out again). */
async function choose(tile: ReturnType<Page["getByTestId"]>) {
  if ((await tile.getAttribute("aria-pressed")) !== "true") await tile.click();
  await expect(tile).toHaveAttribute("aria-pressed", "true");
}

/** Every photo in the upload list has been read (none is still being checked). */
const listed = async (page: Page, count: number) => {
  const items = page.getByTestId("studio-upload-item");
  await expect(items).toHaveCount(count, { timeout: 30_000 });
  await expect(page.locator('[data-testid="studio-upload-item"][data-state="checking"]')).toHaveCount(0, {
    timeout: 30_000,
  });
  return items;
};

type Dropped = { name: string; mimeType: string; buffer: Buffer };

/** Drops files onto an element the way a drag from the desktop does. */
async function dropFiles(page: Page, testId: string, files: Dropped[]) {
  const dataTransfer = await page.evaluateHandle(
    (list) => {
      const dt = new DataTransfer();
      for (const f of list)
        dt.items.add(
          new File([Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0))], f.name, { type: f.mimeType }),
        );
      return dt;
    },
    files.map((f) => ({ name: f.name, mimeType: f.mimeType, base64: f.buffer.toString("base64") })),
  );
  const target = `[data-testid="${testId}"]`;
  await page.dispatchEvent(target, "dragover", { dataTransfer });
  await expect(page.getByTestId("studio-upload")).toHaveAttribute("data-dragging", "true");
  await page.dispatchEvent(target, "drop", { dataTransfer });
  await expect(page.getByTestId("studio-upload")).toHaveAttribute("data-dragging", "false");
}

/**
 * A JPEG drawn in the page (a drawing, not a person): a red block in the STORED top-left corner on a blue ground, with
 * grain when `grain` > 0, which is what makes a camera file heavy.
 */
async function drawnJpeg(page: Page, width: number, height: number, grain: number): Promise<Buffer> {
  const base64 = await page.evaluate(
    async ({ width, height, grain }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const g = canvas.getContext("2d")!;
      g.fillStyle = "#28408c";
      g.fillRect(0, 0, width, height);
      g.fillStyle = "#d21e1e";
      g.fillRect(0, 0, width / 4, height / 4);
      if (grain > 0) {
        const image = g.getImageData(0, 0, width, height);
        const d = image.data;
        let seed = 12345;
        for (let i = 0; i < d.length; i += 4) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const n = ((seed >>> 24) / 255 - 0.5) * 2 * grain;
          d[i] += n;
          d[i + 1] += n;
          d[i + 2] += n;
        }
        g.putImageData(image, 0, 0);
      }
      const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/jpeg", 0.95));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    },
    { width, height, grain },
  );
  return Buffer.from(base64, "base64");
}

/** The same JPEG with a camera's rotation flag (EXIF orientation) written into it, the way a phone stores a photo. */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([
    ...[0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1],
    ...[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0],
    ...[0, 0, 0, 0],
  ]);
  const exif = Buffer.concat([
    Buffer.from([0xff, 0xe1, 0, 2 + 6 + tiff.length]),
    Buffer.from("Exif\0\0", "binary"),
    tiff,
  ]);
  return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
}

/** The colour of the stored image at its top corners, read from the bytes Prism serves. */
async function storedCorners(page: Page, assetId: string) {
  return page.evaluate(async (url) => {
    const bitmap = await createImageBitmap(await (await fetch(url)).blob());
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const g = canvas.getContext("2d")!;
    g.drawImage(bitmap, 0, 0);
    const at = (x: number, y: number) => Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
    return { topLeft: at(40, 40), topRight: at(bitmap.width - 40, 40) };
  }, `/api/assets/${assetId}`);
}

async function openYumeko(page: Page) {
  await page.goto(STUDIO);
  await expect(page.getByTestId("reference-studio")).toBeVisible();
  await page.getByTestId("studio-subject").filter({ hasText: "Yumeko" }).click();
  await expect(page.getByTestId("reference-studio")).toHaveAttribute("data-subject", /^character:/);
}

test("A: the Studio is in the navigation, opens on the first Character and offers every angle", async ({
  page,
}) => {
  await page.goto(P);
  // the navigation is Home, Next step, the seven numbered steps in the order an episode is made, then the
  // specialist pages (Import Story and the Reference Studio among them) under More tools
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link").first()).toHaveText("Home");
  await expect(nav.getByRole("link").nth(1)).toHaveText("Next step");
  const steps = [
    "1 · Story",
    "2 · Cast",
    "3 · Places",
    "4 · Shots",
    "5 · Voices",
    "6 · Film",
    "7 · Sound",
    "8 · Watch",
  ];
  for (const area of steps) await expect(nav.getByText(area, { exact: true })).toBeVisible();
  // in that order: Voices before the Storyboard
  const order = await nav
    .locator("a, div")
    .evaluateAll((els) =>
      els.map((e) => (e.children.length ? "" : (e.textContent ?? "").trim())).filter(Boolean),
    );
  expect(steps.map((x) => order.indexOf(x))).toEqual(
    [...steps.map((x) => order.indexOf(x))].sort((a, b) => a - b),
  );
  expect(order.indexOf("Voices")).toBeLessThan(order.indexOf("Storyboard"));
  // 4 · Shots and 6 · Film open the first episode's shots and its clips; the Shots page points to Film
  await nav.getByRole("link", { name: "Shots & pictures" }).click();
  await expect(page.getByRole("heading", { name: /^Shots — / })).toBeVisible();
  await expect(page.getByTestId("shots-film-link")).toBeVisible();
  await nav.getByRole("link", { name: "Clips", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^Film — / })).toBeVisible();
  await expect(page.locator("#clips")).toBeVisible();
  // 7 · Sound & music: the sound of every shot (the seed's shots have no clips, so none can be made yet)
  await nav.getByRole("link", { name: "Sound & music", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^Sound & music — / })).toBeVisible();
  await expect(page.locator("#sounds")).toBeVisible();
  // and the music for each scene, every scene silent at first
  await expect(page.locator("#music")).toBeVisible();
  await expect(page.getByTestId("music-scene").first()).toHaveAttribute("data-choice", "silent");
  // 8 · Watch ends with the episode's edit and render
  await nav.getByRole("link", { name: "Edit & render" }).click();
  await expect(page).toHaveURL(/\/edit$/);
  await expect(page.getByText("Episode", { exact: true }).first()).toBeVisible();
  // Next step: eight steps, the last two the clips and the sound
  await nav.getByRole("link", { name: "Next step" }).click();
  await expect(page.getByTestId("prep-step")).toHaveCount(8);
  await expect(page.getByTestId("prep-step").nth(6)).toContainText("Clips");
  await expect(page.getByTestId("prep-step").nth(7)).toContainText("Sound");
  await page.goto(P);
  await expect(nav.getByRole("link", { name: "Import Story" })).toBeHidden();
  await expect(nav.getByRole("link", { name: "Shot QA" })).toBeHidden();
  await nav.getByText("More tools").click();
  await expect(nav.getByRole("link", { name: "Shot QA" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Import Story" })).toBeVisible();
  await page.getByRole("link", { name: "Reference Studio", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${STUDIO}$`));
  await expect(page.getByRole("heading", { name: "Reference Studio" })).toBeVisible();
  const studio = page.getByTestId("reference-studio");
  await expect(studio).toHaveAttribute("data-subject", /^character:/);
  // every Character and Location of the project can be worked on
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Yumeko" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Grand Celeste Lobby" })).toBeVisible();
  for (const preset of [
    "portrait",
    "three_quarter",
    "profile_left",
    "profile_right",
    "half_body",
    "full_body",
    "outfit_variant",
    "look_sheet",
    "expression_variant",
    "scene_variation",
  ])
    await expect(page.getByTestId(`studio-preset-${preset}`)).toBeVisible();
  // no photo of her yet: the brief opens on her written description, filled from the Bible, ready to make the front
  // view from words alone (which only fills in the brief)
  const describe = page.getByTestId("studio-describe");
  await expect(describe).toContainText("Describe Yumeko");
  await expect(page.getByTestId("studio-describe-text")).toHaveValue(/shoulder-length black hair/);
  await expect(page.getByTestId("studio-describe-about")).toContainText("Lead — heiress");
  await expect(page.getByTestId("studio-describe-save")).toBeDisabled();
  await page.getByTestId("studio-describe-make").click();
  await expect(page.getByTestId("studio-preset-portrait")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-source-none")).toHaveAttribute("aria-pressed", "true");
  // nothing exists yet: the stage says what to do, and nothing has been billed
  await expect(page.getByTestId("studio-empty")).toContainText("No picture of Yumeko yet");
  await expect(page.getByTestId("studio-spent")).toHaveText("Nothing charged for Yumeko yet");
  // Prism suggests a free model first; the paid one is listed, labelled, and never chosen for the creator
  await expect(page.getByTestId("studio-model")).toHaveValue("mock/mock-image-1");
  await expect(page.getByTestId("studio-model").locator(`option[value="${PAID_MODEL}"]`)).toHaveText(
    "GPT Image 2.5 Flare (OpenAI direct) (paid)",
  );
  await priced(page);
  // a test model says what it draws, its button never promises a picture, and the real model is one click away
  await expect(page.getByTestId("studio-estimate")).toHaveText(
    "No charge: a test model. It draws a coloured pattern, not a real picture.",
  );
  await expect(page.getByTestId("studio-generate")).toHaveText("Generate test pattern");
  await expect(page.getByTestId("studio-use-real-model")).toHaveText(
    "use GPT Image 2.5 Flare (OpenAI direct)",
  );
  await expect(page.getByTestId("studio-sent").locator("summary")).toContainText(
    "Sends no image, only the written description",
  );
});

test("B: a photo the creator adds becomes the starting image, kept as it is, with honest facts about the file", async ({
  page,
}) => {
  await openYumeko(page);
  const bytes = Buffer.from(portraitFixturePng(768, 1024));
  await page.getByTestId("studio-upload-file").setInputFiles({
    name: "yumeko-front.png",
    mimeType: "image/png",
    buffer: bytes,
  });
  await page.getByTestId("studio-upload-as").selectOption("reference");
  await page.getByTestId("studio-upload-submit").click();
  const source = page.getByTestId("studio-source");
  await expect(source).toHaveCount(1, { timeout: 30_000 });
  // it is selected on arrival (the creator added it to use it), and shown large on the stage
  await expect(source.first()).toHaveAttribute("aria-pressed", "true");
  await expect(source.first()).toHaveAttribute("data-origin", "uploaded");
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "start");
  await expect(page.getByTestId("studio-starting")).toBeVisible();
  // and the Studio says that more than one picture can be a starting image
  await expect(page.getByTestId("studio-selection")).toHaveText(
    "1 picture selected. Click more pictures to send them together.",
  );
  const facts = page.getByTestId("studio-inspection");
  await expect(facts).toHaveAttribute("data-verdict", "usable");
  await expect(facts).toContainText("yumeko-front.png");
  await expect(page.getByTestId("studio-source-origin")).toHaveText("uploaded original");
  await expect(facts).toContainText("768 × 1024 px · PNG");
  await expect(page.getByTestId("studio-verdict")).toHaveText("Usable");
  await facts.locator("summary").click();
  await expect(facts).toContainText(
    "Sharpness, lighting and expression are not measured: judge them by eye.",
  );
  await expect(page.getByTestId("studio-usage")).toContainText("In the project:");
  // the stored original is byte-for-byte what was uploaded
  const assetId = (await source.first().getAttribute("data-asset"))!;
  const stored = await page.request.get(`/api/assets/${assetId}`);
  expect(stored.ok()).toBe(true);
  expect(Buffer.from(await stored.body()).equals(bytes)).toBe(true);
});

test("C: a 3/4 view FROM the photo: what will be sent is shown, then a labelled take appears beside its source", async ({
  page,
}) => {
  await openYumeko(page);
  const photo = page.getByTestId("studio-source").first();
  await expect(photo).toHaveAttribute("aria-pressed", "true");
  const photoId = (await photo.getAttribute("data-asset"))!;
  await page.getByTestId("studio-preset-three_quarter").click();
  await priced(page);
  const sent = page.getByTestId("studio-sent");
  await expect(sent.locator("summary")).toContainText("Sends 1 image");
  // the image that will be sent is pictured beside the button that sends it
  await expect(page.getByTestId("studio-sent-strip")).toHaveAttribute("data-count", "1");
  await expect(page.getByTestId("studio-sent-strip").locator("img")).toHaveAttribute(
    "src",
    `/api/assets/${photoId}/preview`,
  );
  await sent.locator("summary").click();
  const prompt = page.getByTestId("studio-prompt");
  await expect(prompt).toContainText("The same person as in the identity reference image");
  await expect(prompt).toContainText("the reference image wins where they differ");
  await expect(prompt).toContainText("Three-quarter view");
  await expect(prompt).toContainText(
    "Background: plain, solid, pure white (#FFFFFF) seamless studio backdrop",
  );
  // made from a photo: the photo's surroundings are not copied
  await expect(prompt).toContainText("Do not copy the surroundings of the reference images");
  // rules for the software, the story's canon and the film's night lighting are not image content
  await expect(prompt).not.toContainText("Guardrails");
  await expect(prompt).not.toContainText("vehicle door");
  await expect(prompt).not.toContainText("Cinematic night photography");

  const generate = page.getByTestId("studio-generate");
  await expect(generate).toHaveText("Generate test pattern");
  await expect(generate).toHaveAttribute("data-paid", "false");
  await generate.click();
  await finished(page, 1);
  const take = page.getByTestId("studio-take");
  await expect(take.locator("h2")).toHaveText("#1 3/4 view");
  // a generated picture is never presented as a photograph, a test model's pattern is never presented as a real
  // picture, and a free model is never shown as money spent
  await expect(page.getByTestId("studio-kind-note")).toHaveText("Generated reference, not a photograph");
  await expect(page.getByTestId("studio-test-take")).toHaveText("Test pattern, not a real picture");
  await expect(page.getByTestId("studio-cost")).toHaveText("No charge");
  await expect(page.getByTestId("studio-spent")).toHaveText("Nothing charged for Yumeko yet");
  await expect(page.getByTestId("studio-result")).toBeVisible();
  // the stage shows what THIS take was made from (named as the take's, not as what comes next), and the record
  // says so too
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "take");
  await expect(page.getByTestId("studio-inputs")).toContainText("Take #1 was made from");
  await expect(page.getByTestId("studio-inputs").locator("img")).toHaveAttribute(
    "src",
    `/api/assets/${photoId}/preview`,
  );
  await page.getByTestId("studio-provenance").locator("summary").click();
  await expect(page.getByTestId("studio-provenance")).toContainText("1 image: yumeko-front.png.");
  // the result joins the starting images, marked as generated, and as the test pattern it is
  const tiles = page.getByTestId("studio-source");
  await expect(tiles).toHaveCount(2);
  await expect(tiles.nth(1)).toHaveAttribute("data-origin", "generated");
  await expect(tiles.nth(1)).toContainText("test pattern");
});

test("D: a second angle, and both compared beside what they started from", async ({ page }) => {
  await openYumeko(page);
  // the creator's photograph is the starting image again on a fresh visit
  await choose(page.getByTestId("studio-source").first());
  await page.getByTestId("studio-preset-profile_left").click();
  await priced(page);
  await page.getByTestId("studio-sent").locator("summary").click();
  await expect(page.getByTestId("studio-prompt")).toContainText("faces the LEFT edge of the picture");
  await page.getByTestId("studio-generate").click();
  await finished(page, 2);
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#2 Left profile");
  await expect(page.getByTestId("studio-take-thumb")).toHaveCount(2);

  const toggles = page.getByTestId("studio-compare-toggle");
  await toggles.nth(0).check();
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "take");
  await toggles.nth(1).check();
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "compare");
  const compare = page.getByTestId("studio-compare");
  await expect(compare.locator("img")).toHaveCount(3);
  await expect(page.getByTestId("studio-compare-start")).toContainText("What they started from");
  await expect(compare).toContainText("#2 Left profile");
  await expect(compare).toContainText("#1 3/4 view");
  await page.getByTestId("studio-compare-exit").click();
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "take");
});

test("E: Use as reference fills the slot the take suggests; the Character page shows a generated reference", async ({
  page,
}) => {
  await openYumeko(page);
  // the older take (#1, the 3/4 view) suggests the 3/4 slot; the newer one (#2, the left profile) the profile slot
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#2 Left profile");
  await expect(page.getByTestId("studio-slot")).toHaveValue("profile");
  await page.getByTestId("studio-take-thumb").nth(1).click();
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#1 3/4 view");
  await expect(page.getByTestId("studio-slot")).toHaveValue("three_quarter");
  // the seeded slot is a placeholder with no image: there is nothing to replace, so nothing to confirm
  await expect(page.getByTestId("studio-confirm-replace-slot")).toHaveCount(0);
  await page.getByTestId("studio-use-reference").click();
  await expect(page.getByTestId("studio-take")).toContainText("Three quarter reference", { timeout: 30_000 });
  await expect(page.getByTestId("studio-take-thumb").nth(1)).toContainText("in use");

  const characterId = (await page.getByTestId("reference-studio").getAttribute("data-subject"))!.split(
    ":",
  )[1]!;
  await page.goto(`${P}/characters/${characterId}`);
  const slot = page.getByTestId("identity-slot-three_quarter");
  await expect(slot.locator("img")).toBeVisible();
  await expect(slot.getByTestId("identity-origin")).toHaveText("generated reference");
  await expect(page.getByTestId("vb-item-three_quarter")).toHaveAttribute("data-done", "true");
  // filling a second image into the same slot from the Studio now asks first
  await page.goto(`${STUDIO}?subject=character:${characterId}`);
  await page.getByTestId("studio-slot").selectOption("three_quarter");
  await expect(page.getByTestId("studio-confirm-replace-slot")).toBeVisible();
  await page.getByTestId("studio-use-reference").click();
  await expect(page.getByText("Yumeko already has a three quarter reference.")).toBeVisible();
});

test("F: a rejected take leaves the starting images, stays in history with its reason, and can be restored", async ({
  page,
}) => {
  await openYumeko(page);
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#2 Left profile");
  await expect(page.getByTestId("studio-source")).toHaveCount(3);
  await page.getByTestId("studio-reject-open").click();
  await page.getByTestId("studio-reject-category").selectOption("identity_drift");
  await page.getByTestId("studio-reject-reason").fill("jaw too narrow");
  await page.getByTestId("studio-reject").click();
  const take = page.getByTestId("studio-take");
  await expect(take).toHaveAttribute("data-rejected", "true", { timeout: 30_000 });
  await expect(page.getByTestId("studio-rejection")).toHaveText("Identity drift · jaw too narrow");
  // kept, not deleted: the picture is still there; it is just no longer something to start from or to use
  await expect(page.getByTestId("studio-result")).toBeVisible();
  await expect(page.getByTestId("studio-source")).toHaveCount(2);
  await expect(page.getByTestId("studio-use")).toHaveCount(0);
  await expect(page.getByTestId("studio-show-rejected")).toBeVisible();

  // a take the Visual Bible uses cannot be rejected until that use ends
  await page.getByRole("button", { name: /^Take 1: 3\/4 view/ }).click();
  await expect(take.locator("h2")).toHaveText("#1 3/4 view");
  await page.getByTestId("studio-reject-open").click();
  await page.getByTestId("studio-reject").click();
  await expect(
    page.getByText(/This image is in use \(Yumeko · three quarter identity reference\)/),
  ).toBeVisible();

  await page.getByTestId("studio-show-rejected").check();
  await page.getByRole("button", { name: /^Take 2: Left profile, rejected/ }).click();
  await page.getByTestId("studio-restore").click();
  await expect(take).toHaveAttribute("data-rejected", "false", { timeout: 30_000 });
  await expect(page.getByTestId("studio-source")).toHaveCount(3);
});

test("G: changing an image sends only the change; the result is new, the photo untouched; settings can be reused", async ({
  page,
}) => {
  await openYumeko(page);
  const photo = page.getByTestId("studio-source").first();
  const photoId = (await photo.getAttribute("data-asset"))!;
  const before = Buffer.from(await (await page.request.get(`/api/assets/${photoId}`)).body());
  await page.getByTestId("studio-mode-change").click();
  await choose(photo);
  for (const edit of [
    "hair_color",
    "wardrobe",
    "lighting_quality",
    "clean_background",
    "replace_background",
    "custom",
  ])
    await expect(page.getByTestId(`studio-edit-${edit}`)).toBeVisible();
  await page.getByTestId("studio-edit-hair_color").click();
  // the change must say what it should be
  await expect(page.getByTestId("studio-problem")).toHaveText("New hair colour: say what it should be.", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("studio-generate")).toBeDisabled();
  await page.getByTestId("studio-value").fill("auburn");
  await priced(page);
  await page.getByTestId("studio-sent").locator("summary").click();
  const prompt = page.getByTestId("studio-prompt");
  await expect(prompt).toContainText(
    "Change only this in the image being edited: Change the hair colour to auburn. Keep the same hairstyle, length and hairline.",
  );
  await expect(prompt).toContainText("Keep everything else exactly as it is");
  // nothing that would re-frame the picture or contradict the change rides along
  await expect(prompt).not.toContainText("Front portrait");
  await expect(prompt).not.toContainText("black hair");
  await expect(page.getByTestId("studio-sent").locator("summary")).toContainText("Sends 1 image");
  // the photo is 3:4; this test model has no such shape, and the Studio says so instead of re-framing silently
  await expect(page.getByTestId("studio-reframed")).toContainText("Your image is 768 × 1024.");
  await expect(page.getByTestId("studio-generate")).toHaveText("Generate test pattern");
  await page.getByTestId("studio-generate").click();
  await finished(page, 3);
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#3 Change");
  await expect(page.getByTestId("studio-kind-note")).toHaveText("Generated change, not the original picture");
  const after = Buffer.from(await (await page.request.get(`/api/assets/${photoId}`)).body());
  expect(after.equals(before), "the original photograph is byte-for-byte unchanged").toBe(true);

  // Reuse these settings loads the request back; nothing is sent until Generate is pressed
  await page.getByTestId("studio-mode-make").click();
  await page.getByTestId("studio-reuse").click();
  await expect(page.getByTestId("studio-mode-change")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("studio-edit-hair_color")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-value")).toHaveValue("auburn");
  await expect(page.getByTestId("studio-take-thumb")).toHaveCount(3);
});

test("H: a Location from words alone, then Use as canonical location", async ({ page }) => {
  await page.goto(STUDIO);
  await page.getByTestId("studio-subject").filter({ hasText: "Grand Celeste Lobby" }).click();
  await expect(page.getByTestId("reference-studio")).toHaveAttribute("data-subject", /^location:/);
  // the same four views as the Location's "Pictures of this place": the lobby is inside, so its main view is too
  for (const preset of ["interior_view", "establishing_view", "alternate_angle", "time_variant"])
    await expect(page.getByTestId(`studio-preset-${preset}`)).toBeVisible();
  for (const preset of ["location_concept", "background", "exterior_view", "portrait"])
    await expect(page.getByTestId(`studio-preset-${preset}`)).toHaveCount(0);
  // the pictures the lobby's scenes need, made together (its main view first)
  await expect(
    page.getByTestId("studio-location-set").locator('[data-testid="location-set-view"][data-view="main"]'),
  ).toHaveCount(1);
  await priced(page);
  await expect(page.getByTestId("studio-sent").locator("summary")).toContainText("Sends no image");
  await page.getByTestId("studio-sent").locator("summary").click();
  await expect(page.getByTestId("studio-prompt")).toContainText("Grand Celeste Lobby");
  // a Location is the film's world, so it carries the project's visual style (a Character studio reference does not)
  await expect(page.getByTestId("studio-prompt")).toContainText("Cinematic night photography");
  await page.getByTestId("studio-generate").click();
  await finished(page, 1);
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#1 Main view (inside)");
  // the seeded Location is locked: making a picture is fine, using it is the creator's explicit unlock away
  await expect(page.getByTestId("studio-locked")).toContainText(
    "Grand Celeste Lobby is locked, so its references and Visual Bible cannot change.",
  );
  await expect(page.getByTestId("studio-use-canonical")).toBeDisabled();
  await page.getByTestId("studio-locked").getByRole("link").click();
  const lobby = page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "Grand Celeste Lobby" }) });
  await lobby.evaluate((el) => {
    (el as HTMLDetailsElement).open = true;
  });
  await lobby.getByRole("button", { name: "Unlock location" }).click();
  await expect(lobby.getByRole("button", { name: "Lock location" })).toBeVisible({ timeout: 30_000 });
  await page.goto(STUDIO);
  await page.getByTestId("studio-subject").filter({ hasText: "Grand Celeste Lobby" }).click();
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText("#1 Main view (inside)");
  await expect(page.getByTestId("studio-locked")).toHaveCount(0);
  await page.getByTestId("studio-use-canonical").click();
  await expect(page.getByTestId("studio-take")).toContainText("Canonical location", { timeout: 30_000 });
  await expect(page.getByTestId("studio-use-canonical")).toBeDisabled();
  await expect(
    page.getByTestId("studio-subject").filter({ hasText: "Grand Celeste Lobby" }).locator("img"),
  ).toBeVisible();
});

test("I: a paid model shows its dollar price before anything is made, and the button carries that amount", async ({
  page,
}) => {
  await openYumeko(page);
  const takesBefore = await page.getByTestId("studio-take-thumb").count();
  await page.getByTestId("studio-mode-make").click();
  await choose(page.getByTestId("studio-source").first());
  await page.getByTestId("studio-preset-half_body").click();
  // from the test model, the real one is one click away; choosing it starts nothing
  await page.getByTestId("studio-use-real-model").click();
  await expect(page.getByTestId("studio-model")).toHaveValue(PAID_MODEL);
  await expect(page.getByTestId("studio-test-model")).toHaveCount(0);
  await priced(page);
  const estimate = page.getByTestId("studio-estimate");
  // one exact price in whole cents: three times Prism's own cost (which only the owner view shows)
  await expect(estimate).toHaveText(/^\$\d+\.\d\d$/);
  const medium = Number((await estimate.innerText()).replace("$", ""));
  expect(medium).toBeGreaterThan(0);
  await expect(page.getByTestId("studio-owner-cost")).toHaveCount(0);
  const generate = page.getByTestId("studio-generate");
  await expect(generate).toHaveAttribute("data-paid", "true");
  await expect(generate).toHaveText(`Generate · $${medium.toFixed(2)}`);
  await expect(page.locator('input[name="confirmedTotalUsd"]')).toHaveCount(1);
  // what is confirmed back is Prism's cost; the price is that cost × 3, rounded up to the cent
  const cost = Number(await page.locator('input[name="confirmedTotalUsd"]').inputValue());
  expect(Math.ceil(cost * 3 * 100 - 1e-9) / 100).toBeCloseTo(medium, 6);
  // a real model offers the picture shapes a reference needs, and its own quality ladder
  await expect(page.getByTestId("studio-format").locator("option").first()).toHaveText("Auto: Portrait 2:3");
  await page.getByTestId("studio-sent").locator("summary").click();
  await expect(page.getByTestId("studio-prompt")).toContainText(
    "Create a new image. The reference images show who or what must be reproduced faithfully",
  );
  await expect(page.getByTestId("studio-prompt")).toContainText("Half-body view");
  // the fine print is in dollars and words, never in provider credits
  await expect(page.getByTestId("studio-basis")).toHaveText(
    "One price for this exact request. It covers the picture, the image sent with it and the prompt text.",
  );
  await expect(page.getByTestId("studio-price")).not.toContainText(/credit/i);
  await expect(page.getByTestId("studio-sent")).not.toContainText(/credit/i);
  // a second starting image is sent WITH the first, and the price says so before anything is made
  const second = page.getByTestId("studio-source").nth(1);
  await second.click();
  await expect(page.getByTestId("studio-selection")).toHaveText(
    "2 pictures selected. They are sent together, as views of the same person.",
  );
  await expect(page.getByTestId("studio-sent").locator("summary")).toContainText("Sends 2 images", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("studio-sent-strip")).toHaveAttribute("data-count", "2");
  const two = Number((await estimate.innerText()).replace("$", ""));
  expect(two).toBeGreaterThan(medium);
  await expect(generate).toHaveText(`Generate · $${two.toFixed(2)}`);
  await expect(page.getByTestId("studio-basis")).toContainText("the 2 images sent with it");
  await second.click();
  await expect(page.getByTestId("studio-sent").locator("summary")).toContainText("Sends 1 image", {
    timeout: 20_000,
  });
  await expect(generate).toHaveText(`Generate · $${medium.toFixed(2)}`);
  await page.getByTestId("studio-quality").selectOption("high");
  await priced(page);
  await expect
    .poll(async () => Number((await estimate.innerText()).replace("$", "")), { timeout: 20_000 })
    .toBeGreaterThan(medium);
  await page.getByTestId("studio-quality").selectOption("low");
  await expect
    .poll(async () => Number((await estimate.innerText()).replace("$", "")), { timeout: 20_000 })
    .toBeLessThan(medium);
  // from words alone it costs less than with a starting image
  await page.getByTestId("studio-quality").selectOption("");
  await page.getByTestId("studio-source-none").click();
  await expect
    .poll(async () => Number((await estimate.innerText()).replace("$", "")), { timeout: 20_000 })
    .toBeLessThan(medium);
  // this story never presses Generate: nothing was queued and nothing was billed
  await page.reload();
  await expect(page.getByTestId("studio-take-thumb")).toHaveCount(takesBefore);
  await expect(page.getByTestId("studio-spent")).toHaveText("Nothing charged for Yumeko yet");
  // the creator's choice of model is remembered: after a reload, and for the next Character too, so the next
  // Generate does not quietly go back to drawing a test pattern. The price is still on the button every time.
  await expect(page.getByTestId("studio-model")).toHaveValue(PAID_MODEL);
  await page.getByTestId("studio-subject").filter({ hasText: "Sean" }).click();
  await expect(page.getByTestId("reference-studio")).toHaveAttribute("data-subject", /^character:/);
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Sean" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByTestId("studio-model")).toHaveValue(PAID_MODEL);
  await priced(page);
  await expect(page.getByTestId("studio-generate")).toHaveText(/^Generate · \$\d+\.\d\d$/);
  await expect(page.getByTestId("studio-take-thumb")).toHaveCount(0);
});

test("J: the Character page opens the Studio for that Character; a small or busy photo is accepted and flagged honestly", async ({
  page,
}) => {
  await page.goto(`${P}/characters`);
  await page.getByRole("link", { name: /Sean/ }).first().click();
  await page.getByTestId("vb-open-studio").click();
  await expect(page.getByTestId("reference-studio")).toHaveAttribute("data-subject", /^character:/);
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Sean" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByTestId("studio-empty")).toContainText("No picture of Sean yet");
  await page.getByTestId("studio-upload-file").setInputFiles({
    name: "sean-small.png",
    mimeType: "image/png",
    buffer: Buffer.from(busyFixturePng(200, 260)),
  });
  await page.getByTestId("studio-upload-submit").click();
  await expect(page.getByTestId("studio-source")).toHaveCount(1, { timeout: 30_000 });
  const facts = page.getByTestId("studio-inspection");
  await expect(facts).toHaveAttribute("data-verdict", "low");
  await expect(page.getByTestId("studio-verdict")).toHaveText("Small image");
  await facts.locator("summary").click();
  await expect(facts).toContainText("The shorter side is 200 px.");
  // and a file that only claims to be a picture is refused in the list, in words the creator can act on: there is
  // nothing to upload
  await page.getByTestId("studio-upload-file").setInputFiles({
    name: "notes.png",
    mimeType: "image/png",
    buffer: Buffer.from("these are words, not a picture, and long enough to be read as a file"),
  });
  const refused = await listed(page, 1);
  await expect(refused).toHaveAttribute("data-state", "refused");
  await expect(page.getByTestId("studio-upload-refused")).toHaveText(
    "This file could not be opened as a picture. It may be damaged, or not really an image.",
  );
  await expect(page.getByTestId("studio-upload-submit")).toBeDisabled();
  await page.getByTestId("studio-upload-remove").click();
  await expect(page.getByTestId("studio-upload-item")).toHaveCount(0);
  await expect(page.getByTestId("studio-source")).toHaveCount(1);
});

test("K: cutting the person out keeps the original pixels, costs nothing, and becomes the Character's cutout", async ({
  page,
}) => {
  await openYumeko(page);
  const takes = await page.getByTestId("studio-take-thumb").count();
  await page.getByTestId("studio-mode-change").click();
  await choose(page.getByTestId("studio-source").first());
  await page.getByTestId("studio-edit-cutout").click();
  await expect(page.getByTestId("studio-edit-cutout")).toHaveAttribute("aria-pressed", "true");
  // this is not a generated change: no model, no format, no price to work out
  await expect(page.getByTestId("studio-cutout-note")).toContainText(
    "No charge. Prism's own tool keeps the original pixels and removes a plain background.",
  );
  await expect(page.getByTestId("studio-generate")).toBeHidden();
  await page.getByTestId("studio-cutout").click();
  await finished(page, takes + 1);
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText(`#${takes + 1} Cutout`);
  await expect(page.getByTestId("studio-kind-note")).toHaveText(
    "Cutout: the original pixels with the background removed",
  );
  await expect(page.getByTestId("studio-cost")).toHaveText("No charge");
  await expect(page.getByTestId("studio-inputs")).toContainText(`Take #${takes + 1} was cut out of`);
  await expect(page.getByTestId("studio-inputs")).toContainText("The original");
  await page.getByTestId("studio-use-cutout").click();
  await expect(page.getByTestId("studio-take")).toContainText("Cutout", { timeout: 30_000 });
  await expect(page.getByTestId("studio-use-cutout")).toBeDisabled();
});

test("L: the upload area takes several photos at once, chosen or dropped; every one becomes a starting image, sent together", async ({
  page,
}) => {
  await page.goto(STUDIO);
  await page.getByTestId("studio-subject").filter({ hasText: "Takumi" }).click();
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Takumi" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // with no picture yet, adding one is the first thing on the screen, in the brief and on the stage
  await expect(page.getByTestId("studio-upload-zone")).toContainText("Add reference photos of Takumi");
  await expect(page.getByTestId("studio-upload-zone")).toContainText("JPEG, PNG or WebP, several at once.");
  await expect(page.getByTestId("studio-empty")).toContainText("No picture of Takumi yet");

  const front = Buffer.from(portraitFixturePng(768, 1024));
  const side = Buffer.from(portraitFixturePng(600, 800));
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("studio-empty-choose").click();
  const dialog = await chooser;
  expect(dialog.isMultiple()).toBe(true);
  await dialog.setFiles([
    { name: "takumi-front.png", mimeType: "image/png", buffer: front },
    { name: "takumi-side.png", mimeType: "image/png", buffer: side },
  ]);
  const items = await listed(page, 2);
  await expect(items.nth(0)).toHaveAttribute("data-state", "ready");
  await expect(items.nth(0)).toContainText("takumi-front.png");
  await expect(items.nth(0).getByTestId("studio-upload-facts")).toHaveText(
    "768 × 1024 px · PNG · 52 KB · Usable",
  );
  await expect(items.nth(1).getByTestId("studio-upload-facts")).toContainText("600 × 800 px · PNG");
  // listed, not sent: nothing has been uploaded yet
  await expect(page.getByTestId("studio-source")).toHaveCount(0);
  await expect(page.getByTestId("studio-upload-submit")).toHaveText("Upload 2 photos");

  // a drop anywhere on the Studio joins the same list; a file that is not a picture is refused there and then
  await dropFiles(page, "studio-surface", [
    { name: "takumi-small.png", mimeType: "image/png", buffer: Buffer.from(portraitFixturePng(240, 320)) },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not a picture") },
  ]);
  await listed(page, 4);
  await expect(items.nth(2).getByTestId("studio-upload-facts")).toContainText("Small image");
  await expect(items.nth(3)).toHaveAttribute("data-state", "refused");
  await expect(items.nth(3).getByTestId("studio-upload-refused")).toHaveText(
    "This is not a JPEG, PNG or WebP picture.",
  );
  await expect(page.getByTestId("studio-upload-submit")).toHaveText("Upload 3 photos");
  await items.nth(2).getByTestId("studio-upload-remove").click();
  await expect(page.getByTestId("studio-upload-submit")).toHaveText("Upload 2 photos");

  // one slot holds one photo
  await page.getByTestId("studio-upload-as").selectOption("front");
  await expect(page.getByTestId("studio-upload-one-per-slot")).toBeVisible();
  await expect(page.getByTestId("studio-upload-submit")).toBeDisabled();
  await page.getByTestId("studio-upload-as").selectOption("reference");

  await page.getByTestId("studio-upload-submit").click();
  const tiles = page.getByTestId("studio-source");
  await expect(tiles).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByTestId("studio-upload-status")).toHaveText(
    "2 photos added to Takumi\u2019s pictures.",
  );
  // EVERY photo of the batch is a starting image (they were added to be used), numbered in the order it is sent
  const selected = page.locator('[data-testid="studio-source"][aria-pressed="true"]');
  await expect(selected).toHaveCount(2);
  await expect(page.getByTestId("studio-selection")).toHaveText(
    "2 pictures selected. They are sent together, as views of the same person.",
  );
  // the stage shows them all, at a size they can be checked at
  await expect(page.getByTestId("studio-surface")).toHaveAttribute("data-view", "start");
  await expect(page.getByTestId("studio-starting-set")).toHaveAttribute("data-count", "2");
  await expect(page.getByTestId("studio-starting")).toHaveCount(2);
  await expect(page.getByTestId("studio-starting-note")).toHaveText(
    "Your 2 starting images, sent together as views of the same person. Choose what to make from them, then Generate.",
  );
  // each has its own line of facts
  const facts = page.getByTestId("studio-inspection");
  await expect(facts).toHaveCount(2);
  await expect(facts.nth(0)).toContainText("takumi-front.png");
  await expect(facts.nth(0).getByTestId("studio-source-origin")).toHaveText("uploaded original");
  await expect(facts.nth(1)).toContainText("takumi-side.png");
  await expect(facts.nth(1)).toContainText("600 × 800 px");
  // and the request sends both: the count, the pictures beside the button and the prompt all agree
  await priced(page);
  const sent = page.getByTestId("studio-sent");
  await expect(sent.locator("summary")).toContainText("Sends 2 images");
  await expect(page.getByTestId("studio-sent-strip")).toHaveAttribute("data-count", "2");
  await sent.locator("summary").click();
  await expect(page.getByTestId("studio-prompt")).toContainText(
    "The same person as in the identity reference images",
  );
  await expect(page.getByTestId("studio-prompt")).toContainText("the reference images win where they differ");
  await sent.locator("summary").click();
  // stored exactly as chosen
  const frontTile = page.getByRole("button", { name: /^takumi-front\.png/ });
  const stored = await page.request.get(`/api/assets/${await frontTile.getAttribute("data-asset")}`);
  expect(Buffer.from(await stored.body()).equals(front)).toBe(true);
  // taking one out is one click, and so is putting every photo back
  await page.getByRole("button", { name: /^takumi-side\.png/ }).click();
  await expect(selected).toHaveCount(1);
  await expect(page.getByTestId("studio-selection")).toContainText(
    "1 picture selected. Click more pictures to send them together.",
  );
  await expect(page.getByTestId("studio-starting")).toHaveCount(1);
  await expect(sent.locator("summary")).toContainText("Sends 1 image", { timeout: 20_000 });
  await page.getByTestId("studio-select-photos").click();
  await expect(selected).toHaveCount(2);
  await expect(page.getByTestId("studio-select-photos")).toHaveCount(0);
  await expect(sent.locator("summary")).toContainText("Sends 2 images", { timeout: 20_000 });
  // what was refused is still listed, with its reason, until the creator clears it
  await expect(page.getByTestId("studio-upload-item")).toHaveCount(1);
  await page.getByTestId("studio-upload-remove").click();
  await expect(page.getByTestId("studio-upload-item")).toHaveCount(0);
  // with pictures to start from, the upload area stays on the screen
  await expect(page.getByTestId("studio-upload-zone")).toContainText("Add reference photos");
  await expect(page.getByTestId("studio-upload-choose")).toBeVisible();
});

test("M: a photo too large for one upload, and one its camera stored turned, are added as copies that say so", async ({
  page,
}) => {
  await page.goto(STUDIO);
  await page.getByTestId("studio-subject").filter({ hasText: "Takumi" }).click();
  await expect(page.getByTestId("studio-source")).toHaveCount(2);
  await expect(page.getByTestId("studio-upload-zone")).toContainText(
    "A photo over 977 KB is added as a smaller copy.",
  );
  // a camera-sized photograph, heavier than one upload can carry on this server
  const heavy = await drawnJpeg(page, 3000, 4000, 8);
  expect(heavy.length).toBeGreaterThan(2_000_000);
  // a portrait photograph the way a phone stores it: 1600 wide in the file, flagged "turn a quarter"
  const turned = withOrientation(await drawnJpeg(page, 1600, 1200, 0), 6);
  expect(readJpegOrientation(turned)).toBe(6);
  expect(readImageSize(turned)).toEqual({ width: 1600, height: 1200 });

  await page.getByTestId("studio-upload-file").setInputFiles([
    { name: "IMG_2041.jpg", mimeType: "image/jpeg", buffer: heavy },
    { name: "IMG_0007.jpg", mimeType: "image/jpeg", buffer: turned },
  ]);
  const items = await listed(page, 2);
  // the list shows what will be SENT, and says it is a copy and why
  await expect(items.nth(0)).toHaveAttribute("data-copy", "too_large");
  await expect(items.nth(0).getByTestId("studio-upload-facts")).toContainText("1536 × 2048 px · JPEG");
  await expect(items.nth(0).getByTestId("studio-upload-copy")).toContainText(
    "is more than one upload can carry here (977 KB). This smaller copy is added instead. Your full-size file (3000 × 4000,",
  );
  await expect(items.nth(1)).toHaveAttribute("data-copy", "turned");
  await expect(items.nth(1).getByTestId("studio-upload-facts")).toContainText("1200 × 1600 px · JPEG");
  await expect(items.nth(1).getByTestId("studio-upload-copy")).toHaveText(
    "Your camera stored this photo turned on its side. This upright copy is added, so every tool sees it the right way up.",
  );
  await page.getByTestId("studio-upload-submit").click();
  const tiles = page.getByTestId("studio-source");
  await expect(tiles).toHaveCount(4, { timeout: 60_000 });
  await expect(page.getByTestId("studio-upload-item")).toHaveCount(0);

  // both copies join the two photos already selected: four starting images, all on the stage
  await expect(page.locator('[data-testid="studio-source"][aria-pressed="true"]')).toHaveCount(4);
  await expect(page.getByTestId("studio-selection")).toHaveAttribute("data-count", "4");
  await expect(page.getByTestId("studio-starting-set")).toHaveAttribute("data-count", "4");
  await expect(page.getByTestId("studio-starting")).toHaveCount(4);
  const factsOf = (assetId: string) =>
    page.locator(`[data-testid="studio-inspection"][data-asset="${assetId}"]`);

  // the smaller copy: it fits, it is a JPEG of the size shown, and the Studio never calls it the original
  const smallerTile = page.getByRole("button", { name: /^IMG_2041-copy-1536x2048\.jpg/ });
  await expect(smallerTile).toHaveAttribute("aria-pressed", "true");
  const smallerId = (await smallerTile.getAttribute("data-asset"))!;
  const facts = factsOf(smallerId);
  await expect(facts).toContainText("IMG_2041-copy-1536x2048.jpg");
  await expect(facts.getByTestId("studio-source-origin")).toHaveText("uploaded copy");
  await facts.locator("summary").click();
  await expect(facts).toContainText(
    "A smaller copy made in the browser when it was added: one upload here could not carry it at full size. The file chosen was IMG_2041.jpg (3000 × 4000,",
  );
  const smaller = Buffer.from(await (await page.request.get(`/api/assets/${smallerId}`)).body());
  expect(smaller.length).toBeLessThanOrEqual(1_000_000);
  expect(readImageSize(smaller)).toEqual({ width: 1536, height: 2048 });

  // the upright copy: no rotation flag left, the pixels themselves are upright (the stored top-left corner of the
  // camera file is the top-RIGHT corner of the picture once it is turned the way the flag says)
  const uprightTile = page.getByRole("button", { name: /^IMG_0007-copy-1200x1600\.jpg/ });
  await expect(uprightTile).toHaveAttribute("aria-pressed", "true");
  const uprightId = (await uprightTile.getAttribute("data-asset"))!;
  const upright = Buffer.from(await (await page.request.get(`/api/assets/${uprightId}`)).body());
  expect(readJpegOrientation(upright)).toBeNull();
  expect(readImageSize(upright)).toEqual({ width: 1200, height: 1600 });
  const corners = await storedCorners(page, uprightId);
  expect(corners.topRight[0]).toBeGreaterThan(170);
  expect(corners.topRight[2]).toBeLessThan(90);
  expect(corners.topLeft[0]).toBeLessThan(90);
  expect(corners.topLeft[2]).toBeGreaterThan(100);
  await expect(factsOf(uprightId).getByTestId("studio-source-origin")).toHaveText("uploaded copy");
  await expect(page.getByTestId("studio-source-turned")).toHaveCount(0);
});

test("N: photos added after a picture was made open the stage, all selected; Generate sends every one of them", async ({
  page,
}) => {
  await openYumeko(page);
  const surface = page.getByTestId("studio-surface");
  const selected = page.locator('[data-testid="studio-source"][aria-pressed="true"]');
  const sent = page.getByTestId("studio-sent").locator("summary");
  // her one photograph is older than her newest picture, so the Studio opens on that picture; the photograph, not a
  // generated picture, is what the next one starts from
  await expect(surface).toHaveAttribute("data-view", "take");
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveAttribute("data-origin", "uploaded");
  const takes = await page.getByTestId("studio-take-thumb").count();
  const tiles = await page.getByTestId("studio-source").count();
  // what the next picture starts from can be put on the stage without changing the selection, and the picture she
  // was looking at is one click away again
  await expect(page.getByTestId("studio-show-start")).toHaveText("Show it large");
  await page.getByTestId("studio-show-start").click();
  await expect(surface).toHaveAttribute("data-view", "start");
  await expect(page.getByTestId("studio-starting")).toHaveCount(1);
  await expect(page.getByTestId("studio-show-start")).toHaveCount(0);
  await expect(selected).toHaveCount(1);
  await page.getByTestId("studio-back-to-take").click();
  await expect(surface).toHaveAttribute("data-view", "take");

  // two more photographs, dropped on the page: a side view, and one in the shape of a full phone screenshot
  await dropFiles(page, "studio-surface", [
    { name: "yumeko-side.png", mimeType: "image/png", buffer: Buffer.from(portraitFixturePng(600, 800)) },
    {
      name: "Screenshot_yumeko.png",
      mimeType: "image/png",
      buffer: Buffer.from(portraitFixturePng(540, 1200)),
    },
  ]);
  await listed(page, 2);
  await page.getByTestId("studio-upload-submit").click();
  await expect(page.getByTestId("studio-source")).toHaveCount(tiles + 2, { timeout: 30_000 });
  // all three of her photographs are starting images now, and the stage shows them instead of the older picture
  await expect(selected).toHaveCount(3);
  for (const tile of await selected.all()) await expect(tile).toHaveAttribute("data-origin", "uploaded");
  await expect(page.getByTestId("studio-selection")).toHaveText(
    "3 pictures selected. They are sent together, as views of the same person.",
  );
  await expect(surface).toHaveAttribute("data-view", "start");
  await expect(page.getByTestId("studio-starting-set")).toHaveAttribute("data-count", "3");
  await expect(page.getByTestId("studio-starting")).toHaveCount(3);
  await expect(page.getByTestId("studio-take")).toHaveCount(0);
  // the very long one is flagged, in words the creator can act on
  await expect(page.getByTestId("studio-source-elongated")).toHaveText(
    "A very long shape (a full phone screenshot?). If the person is small in the frame, or the picture shows anything else, crop it first.",
  );
  await priced(page);
  await expect(sent).toContainText("Sends 3 images");
  await expect(page.getByTestId("studio-sent-strip")).toHaveAttribute("data-count", "3");

  // a fresh visit opens on the photographs too: nothing has been made since they were added
  await page.reload();
  await expect(surface).toHaveAttribute("data-view", "start");
  await expect(selected).toHaveCount(3);
  await expect(page.getByTestId("studio-starting")).toHaveCount(3);
  // the picture she was looking at is one click away
  await page.getByTestId("studio-back-to-take").click();
  await expect(surface).toHaveAttribute("data-view", "take");
  await expect(page.getByTestId("studio-take")).toBeVisible();
  await expect(page.getByTestId("studio-back-to-take")).toHaveCount(0);
  // and choosing among the starting images brings them back to the stage
  await page.getByRole("button", { name: /^yumeko-side\.png/ }).click();
  await expect(surface).toHaveAttribute("data-view", "start");
  await expect(page.getByTestId("studio-starting")).toHaveCount(2);
  await page.getByTestId("studio-select-photos").click();
  await expect(selected).toHaveCount(3);
  await expect(page.getByTestId("studio-starting")).toHaveCount(3);

  // Generate with the free test model: the take was made from all three, in the order they were numbered
  await page.getByTestId("studio-preset-three_quarter").click();
  await priced(page);
  await expect(sent).toContainText("Sends 3 images");
  await page.getByTestId("studio-generate").click();
  await finished(page, takes + 1);
  await expect(surface).toHaveAttribute("data-view", "take");
  const inputs = page.getByTestId("studio-inputs");
  await expect(inputs).toContainText(`Take #${takes + 1} was made from 3 images`);
  await expect(inputs.locator("img")).toHaveCount(3);
  await page.getByTestId("studio-provenance").locator("summary").click();
  await expect(page.getByTestId("studio-provenance")).toContainText(
    "3 images: yumeko-front.png; Screenshot_yumeko.png; yumeko-side.png.",
  );
  await expect(page.getByTestId("studio-cost")).toHaveText("No charge");
  // now the newest picture is newer than every photograph: a fresh visit opens on it, with the photographs still
  // the starting images
  await page.reload();
  await expect(surface).toHaveAttribute("data-view", "take");
  await expect(page.getByTestId("studio-take").locator("h2")).toHaveText(`#${takes + 1} 3/4 view`);
  await expect(selected).toHaveCount(3);
  await expect(page.getByTestId("studio-spent")).toHaveText("Nothing charged for Yumeko yet");
});

test("O: the reference set: what is in each view, Make it for an empty one, and one click to add a take or a photo", async ({
  page,
}) => {
  await openYumeko(page);
  const set = page.getByTestId("studio-reference-set");
  const view = (id: string) => set.locator(`[data-testid="studio-set-view"][data-view="${id}"]`);
  await expect(set).toContainText("Yumeko's reference set");
  // story E put take #1 into the 3/4 slot; the seeded front and profile slots hold no image
  await expect(view("three_quarter")).toHaveAttribute("data-filled", "true");
  await expect(view("three_quarter")).toContainText("take #1");
  await expect(view("profile")).toHaveAttribute("data-filled", "false");
  await expect(page.getByTestId("studio-set-count")).toHaveText("(1 of 6 views)");
  await set.locator("summary").click();
  await expect(page.getByTestId("studio-set-guidance")).toContainText("4 to 8 good ones");
  // her Look's picture is a slot of the same panel; the seeded Look is locked, and says where to unlock it
  const look = set.getByTestId("studio-set-look");
  await expect(look).toHaveCount(1);
  await expect(look).toContainText("Episode 1");
  await expect(look).toContainText("Locked.");
  await expect(look.getByRole("link", { name: "Unlock" })).toHaveAttribute("href", /\/characters\//);

  // an empty view: Make it fills in the brief (nothing is made until Generate)
  const takes = await page.getByTestId("studio-take-thumb").count();
  await view("profile").getByTestId("studio-set-make").click();
  await expect(page.getByTestId("studio-preset-profile_left")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-take-thumb")).toHaveCount(takes);
  await priced(page);
  await page.getByTestId("studio-generate").click();
  await finished(page, takes + 1);

  // the take suggests the view it was made for; one click puts it there
  const onTake = page.getByTestId("studio-use");
  const add = onTake.getByTestId("studio-add-to-set-submit");
  await expect(onTake.getByTestId("studio-set-choice")).toHaveValue("profile");
  await expect(add).toHaveText("Add to the set as left profile");
  await add.click();
  await expect(view("profile")).toHaveAttribute("data-filled", "true", { timeout: 30_000 });
  await expect(view("profile")).toContainText(`take #${takes + 1}`);
  await expect(add).toHaveText("In the set as left profile");
  await expect(page.getByTestId("studio-set-count")).toHaveText("(2 of 6 views)");

  // the creator's own photo as the front, which is the canonical identity
  // (all three of her photos are starting images: each has a line of facts that opens to its details)
  await expect(page.getByRole("button", { name: /^yumeko-front\.png/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const facts = page.locator('[data-testid="studio-inspection"]').filter({ hasText: "yumeko-front.png" });
  await facts.locator("summary").first().click();
  const photoControl = facts.getByTestId("studio-add-to-set");
  await photoControl.getByTestId("studio-set-choice").selectOption("front");
  await expect(photoControl.getByTestId("studio-add-to-set-submit")).toHaveText("Add to the set as front");
  await photoControl.getByTestId("studio-add-to-set-submit").click();
  await expect(view("front")).toHaveAttribute("data-filled", "true", { timeout: 30_000 });
  await expect(view("front")).toContainText("your photo");
  await expect(view("front")).toContainText("canonical");
  await expect(page.getByTestId("studio-set-count")).toHaveText("(3 of 6 views)");

  // Choose on a view: pick any picture of hers
  await view("half_body").getByTestId("studio-set-choose").click();
  const picker = page.getByTestId("studio-set-picker");
  await expect(picker).toContainText("Choose the half body");
  await picker.locator('[data-testid="studio-set-pick"]').first().click();
  await expect(view("half_body")).toHaveAttribute("data-filled", "true", { timeout: 30_000 });
  await expect(view("half_body").getByTestId("studio-set-message")).toHaveText("Added");
  await expect(picker).toHaveCount(0);

  // drag a take onto a view
  const thumb = page.getByTestId("studio-take-thumb").first();
  // a synthetic drag cannot scroll the page mid-drag (a person's browser does): the take and the view must both be
  // on screen, which the roomier Prism layout no longer guarantees at 720 px
  await page.setViewportSize({ width: 1280, height: 1100 });
  await thumb.scrollIntoViewIfNeeded();
  await thumb.dragTo(view("full_body"));
  await expect(view("full_body")).toHaveAttribute("data-filled", "true", { timeout: 30_000 });
  await expect(view("full_body")).toContainText("take #");
  await expect(page.getByTestId("studio-set-count")).toHaveText("(5 of 6 views)");

  // dropping onto a filled view replaces it (the drop is the explicit act); the old picture stays in the library
  // (the tile is at the top of the page and the view far below it: the drop is dispatched the way a browser does)
  const before = await view("profile").locator("img").getAttribute("src");
  const photoId = (await page.getByTestId("studio-source").first().getAttribute("data-asset"))!;
  const dataTransfer = await page.evaluateHandle((assetId) => {
    const dt = new DataTransfer();
    dt.setData("application/x-prism-picture", JSON.stringify({ assetId, attemptId: null }));
    return dt;
  }, photoId);
  await view("profile").dispatchEvent("dragover", { dataTransfer });
  await view("profile").dispatchEvent("drop", { dataTransfer });
  await expect(view("profile").getByTestId("studio-set-message")).toHaveText("Replaced", { timeout: 30_000 });
  await expect(view("profile").locator("img")).not.toHaveAttribute("src", before!);
  const old = await page.request.get(before!);
  expect(old.ok()).toBe(true);
});

test("P: the Production checklist lists what each person, outfit, place and Shot still needs, with the button for each", async ({
  page,
}) => {
  await page.goto(P);
  // Home: the four areas, each with where it stands and the one next thing
  const areas = page.getByTestId("home-area");
  await expect(areas).toHaveCount(4);
  await expect(page.locator('[data-testid="home-area"][data-area="cast"]')).toContainText("Yumeko");
  await expect(page.locator('[data-testid="home-area"][data-area="world"]')).toContainText("places pictured");
  await expect(page.getByTestId("home-next")).toContainText("Next steps");
  // and the full list, one click away
  await page
    .getByTestId("home-next")
    .getByRole("link", { name: /^All \d+$/ })
    .click();
  await expect(page.getByRole("heading", { name: "Production checklist" })).toBeVisible();
  const next = page.getByTestId("checklist-next");
  await expect(next).toContainText("Next steps for");
  const steps = page.getByTestId("checklist-step");
  expect(await steps.count()).toBeGreaterThan(0);
  // every person in the Episode's Shots, with their photos and views
  const yumeko = page.getByTestId("checklist-person").filter({ hasText: "Yumeko" });
  await expect(yumeko).toContainText("photos of their own");
  await expect(yumeko).toContainText("Front");
  // every Shot has a light
  const shots = page.getByTestId("checklist-shot");
  expect(await shots.count()).toBeGreaterThan(5);
  for (const light of await shots.evaluateAll((els) => els.map((e) => e.getAttribute("data-light"))))
    expect(["ready", "partial", "blocked"]).toContain(light);
  // a person step opens the Studio on that person, already set up
  const sean = steps.filter({ hasText: "Add photos of Sean (1 of 4)" });
  await expect(sean).toHaveCount(1);
  await sean.getByTestId("checklist-step-go").click();
  await expect(page.getByTestId("reference-studio")).toHaveAttribute("data-subject", /^character:/);
  await expect(page.getByTestId("studio-subject").filter({ hasText: "Sean" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("Q: a series from a prompt: the season planned, edited and refined without reloading, then every episode written (free here)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const premise =
    "A shy sushi apprentice in Osaka secretly enters a televised cooking contest under a false name.";
  await page.getByTestId("new-project-premise").fill(premise);
  // the count can be typed (any number, up to 500); the shortcuts set it too
  await page.getByTestId("new-series-episodes-input").fill("120");
  await expect(page.getByTestId("new-series-episodes-input")).toHaveValue("120");
  await page.getByTestId("new-series-episodes-6").click();
  await expect(page.getByTestId("new-series-episodes-input")).toHaveValue("6");
  // the title is the creator's own, in the box itself
  await page.getByTestId("new-series-title").fill("Night Counter");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/night-counter\/start$/);
  await expect(page.getByRole("heading", { name: "Start your series" })).toBeVisible();
  await expect(page.getByTestId("start-premise")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("start-premise-text")).toHaveText(premise);
  await expect(page.getByTestId("start-plan")).toHaveAttribute("data-state", "now");
  await expect(page.getByTestId("start-plan")).toContainText("Plan the season (6 episodes)");
  await expect(page.getByTestId("start-write")).toHaveAttribute("data-state", "later");
  await expect(page.getByRole("navigation").getByRole("link", { name: "Start from a prompt" })).toBeVisible();
  // the plan can be written by hand from the start
  await expect(page.getByTestId("start-plan-editor")).toHaveAttribute("data-source", "episodes");

  // plan the season: the price is on the button; Prism's plan arrives in the editor on its own (no reload)
  const planGo = page.getByTestId("start-plan-go");
  await expect(planGo).toHaveText(/^Plan 6 episodes with Prism · free with /);
  await planGo.click();
  const editor = page.getByTestId("start-plan-editor");
  await expect(editor).toHaveAttribute("data-source", "prism", { timeout: 30_000 });
  await expect(editor.getByTestId("start-plan-draft-note")).toContainText("Prism's plan.");
  await expect(editor.getByTestId("start-plan-episode")).toHaveCount(6);
  await expect(editor.getByLabel("What happens in episode 1")).not.toHaveValue("");
  // edit Prism's plan before using it
  await editor.getByLabel("Episode 2 title").fill("The Tasting");
  await editor.getByLabel("What happens in episode 2").fill("He cooks for the judges under his false name.");
  await editor.getByTestId("start-plan-save").click();
  await expect(page.getByTestId("start-plan")).toHaveAttribute("data-state", "done", { timeout: 30_000 });
  await expect(editor).toHaveAttribute("data-source", "episodes");
  await page.reload();
  await expect(page.getByTestId("start-plan-editor").getByLabel("Episode 2 title")).toHaveValue(
    "The Tasting",
  );

  // refine: an unsaved edit is saved with it; Prism's revision arrives on its own; "Keep my plan" sets it aside
  await editor.getByLabel("Episode 3 title").fill("The Rival");
  const refine = editor.getByTestId("start-plan-refine");
  await expect(refine.getByTestId("start-plan-refine-go")).toHaveText(/^Save and refine · free with /);
  await refine.getByTestId("start-plan-note").fill("Raise the stakes in the middle of the season.");
  await refine.getByTestId("start-plan-refine-go").click();
  await expect(editor).toHaveAttribute("data-source", "prism", { timeout: 30_000 });
  await expect(editor.getByTestId("start-plan-draft-note")).toContainText("Prism's revised plan.");
  await editor.getByTestId("start-plan-keep").click();
  await expect(editor).toHaveAttribute("data-source", "episodes", { timeout: 30_000 });
  await expect(editor.getByLabel("Episode 2 title")).toHaveValue("The Tasting");
  await expect(editor.getByLabel("Episode 3 title")).toHaveValue("The Rival");
  // each episode's length: one value for all, then one changed by hand
  await editor.getByTestId("start-plan-all-minutes-input").fill("24");
  await editor.getByTestId("start-plan-all-minutes-go").click();
  await expect(editor.getByLabel("Episode 6 length in minutes")).toHaveValue("24");
  await editor.getByLabel("Episode 3 length in minutes").fill("45");
  await editor.getByTestId("start-plan-save").click();
  await expect(page.getByTestId("start-write")).toContainText("45 min", { timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("start-plan-editor").getByLabel("Episode 3 length in minutes")).toHaveValue(
    "45",
  );

  // write all 6: the writer and the episodes are chosen (every one is ticked to start with), then a confirmation
  // names the price before anything runs
  const write = page.getByTestId("write-it");
  await expect(write.locator('[data-testid="write-it-writer"][data-value="recommended"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const boxes = write.getByTestId("write-it-episode");
  await expect(boxes).toHaveCount(6);
  await write.getByTestId("write-it-none").click();
  await expect(write.getByTestId("write-it-open")).toBeDisabled();
  await boxes.nth(1).check();
  await boxes.nth(3).check();
  await expect(write.getByTestId("write-it-open")).toHaveText("Write 2 episodes…");
  await write.getByTestId("write-it-all").click();
  await expect(write.getByTestId("write-it-open")).toHaveText("Write all 6 episodes…");
  await expect(write.getByTestId("write-it-price")).toHaveText(/^free with /);
  await write.getByTestId("write-it-open").click();
  const confirm = page.getByTestId("write-it-confirm");
  await expect(confirm).toContainText("Write all 6 episodes?");
  await expect(confirm).toContainText("Nothing goes into a script until you accept it.");
  await confirm.getByTestId("write-it-confirm-go").click();
  await expect(page.getByTestId("start-writing-row")).toHaveCount(6, { timeout: 30_000 });
  // each episode becomes ready to review on its own Write page
  await expect(async () => {
    await page.reload();
    await expect(page.locator('[data-testid="start-writing-row"][data-state="ready"]')).toHaveCount(6, {
      timeout: 1000,
    });
  }).toPass({ timeout: 60_000 });
  await page.getByTestId("start-writing-review").first().click();
  await expect(page).toHaveURL(/\/projects\/night-counter\/episodes\/ep-1\/write\?session=/);
});

test("R: a take is archived out of the Studio and restored (delete offered); a set view is refused", async ({
  page,
}) => {
  await openYumeko(page);
  // a fresh take (free test model), then Archive on it
  const takes = await page.getByTestId("studio-take-thumb").count();
  await priced(page);
  await page.getByTestId("studio-generate").click();
  await finished(page, takes + 1);
  const take = page.getByTestId("studio-take");
  const attempt = await take.getAttribute("data-attempt");
  await take.getByTestId("studio-archive").click();
  await expect(page.locator(`[data-testid="studio-take-thumb"][data-attempt="${attempt}"]`)).toHaveCount(0, {
    timeout: 30_000,
  });
  const archived = page.getByTestId("studio-archived");
  await expect(archived.locator("summary")).toHaveText(/^Archived \(\d+\)$/);
  await archived.locator("summary").click();
  const item = archived.getByTestId("studio-archived-item").filter({ hasText: `Take #${takes + 1}` });
  // nothing depends on it: it can be deleted (to the Trash); here it is restored instead
  await expect(item.getByTestId("studio-delete")).toBeVisible();
  // Restore puts it back among the takes
  await item.getByTestId("studio-restore").click();
  await expect(page.locator(`[data-testid="studio-take-thumb"][data-attempt="${attempt}"]`)).toHaveCount(1, {
    timeout: 30_000,
  });

  // a picture that is a view of the reference set (the left profile, a take since story O) is refused with what to
  // change first, and stays where it is
  const profile = page.locator('[data-testid="studio-set-view"][data-view="profile"]');
  await expect(profile).toHaveAttribute("data-filled", "true");
  const inSet = await profile.getAttribute("data-asset");
  // from its Start from tile: selected alone, its card offers Archive too
  await page.getByTestId("studio-source-none").click();
  await choose(page.locator(`[data-testid="studio-source"][data-asset="${inSet}"]`));
  await page
    .locator(`[data-testid="studio-inspection"][data-asset="${inSet}"]`)
    .getByTestId("studio-archive")
    .click();
  await expect(page.getByText(/take it out of the reference set first/)).toBeVisible();
  await expect(profile).toHaveAttribute("data-asset", inSet!);
});

test("S: Archive is in view on every selected photo, and a Character's page lists every picture with Archive", async ({
  page,
}) => {
  await openYumeko(page);
  // several of the creator's photos selected: each line keeps its Archive in view (not folded away)
  const photos = page.locator('[data-testid="studio-source"][data-origin="uploaded"]');
  expect(await photos.count()).toBeGreaterThan(1);
  for (const i of [0, 1]) await choose(photos.nth(i));
  const lines = page.getByTestId("studio-inspection");
  expect(await lines.count()).toBeGreaterThan(1);
  for (const line of await lines.all()) await expect(line.getByTestId("studio-archive")).toBeVisible();

  // the Character page: every picture, each with Archive, and the archive under them
  await page.goto(`${P}/characters`);
  await page.getByRole("main").getByRole("link", { name: "Yumeko" }).first().click();
  await expect(page).toHaveURL(/\/characters\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: "Yumeko", level: 1 })).toBeVisible();
  const panel = page.getByTestId("character-pictures");
  const pictures = panel.getByTestId("character-picture");
  await expect(pictures.first()).toBeVisible();
  const before = await pictures.count();
  expect(before).toBeGreaterThan(0);
  for (const p of await pictures.all()) await expect(p.getByTestId("studio-archive")).toBeVisible();
  // a take that has no job: archive it here, find it in Archived, restore it
  const free = pictures.filter({ hasText: "generated reference" }).first();
  const asset = await free.getAttribute("data-asset");
  await free.getByTestId("studio-archive").click();
  await expect(panel.locator(`[data-testid="character-picture"][data-asset="${asset}"]`)).toHaveCount(0, {
    timeout: 30_000,
  });
  await panel.getByTestId("studio-archived").locator("summary").click();
  const item = panel.locator(`[data-testid="studio-archived-item"][data-asset="${asset}"]`);
  await item.getByTestId("studio-restore").click();
  await expect(pictures).toHaveCount(before, { timeout: 30_000 });
});

test("T: on the Projects page a project is archived, restored, and deleted only once its title is typed", async ({
  page,
}) => {
  await page.goto("/");
  // a title alone (no idea yet) makes an empty project, as before
  await page.getByTestId("new-series-more").locator("summary").click();
  await page.getByTestId("new-series-title").fill("Throwaway Pilot");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/throwaway-pilot$/);
  await page.goto("/");
  const row = page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]');
  await expect(row).toHaveCount(1);

  // archive: it leaves the list and waits under Archived; Restore brings it back
  await row.getByTestId("project-archive").click();
  const archived = page.getByTestId("projects-archived");
  await expect(archived).toBeVisible({ timeout: 30_000 });
  await expect(
    page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]:not([data-archived])'),
  ).toHaveCount(0);
  await archived.locator("summary").click();
  await archived.locator('[data-slug="throwaway-pilot"]').getByTestId("project-restore").click();
  await expect(
    page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]:not([data-archived])'),
  ).toHaveCount(1, {
    timeout: 30_000,
  });

  // delete: a confirmation, then the project goes to the Trash (out of the list, can't be opened)
  const live = page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]');
  await live.getByTestId("project-delete-open").click();
  const confirm = live.getByTestId("project-delete-confirm");
  await expect(confirm).toContainText("restore it for 30 days");
  await confirm.getByTestId("project-delete").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]')).toHaveCount(0, {
    timeout: 30_000,
  });
  await page.goto("/projects/throwaway-pilot");
  await expect(page.getByText(/not found|could not be found|404/i).first()).toBeVisible();

  // the Trash on the Projects page: Restore brings it back whole
  await page.goto("/");
  const trash = page.getByTestId("projects-trash");
  await trash.locator("summary").click();
  const trashed = trash.locator('[data-testid="project-trash-row"][data-slug="throwaway-pilot"]');
  await expect(trashed).toContainText("30 days left");
  await trashed.getByTestId("project-trash-restore").click();
  await expect(page.locator('[data-testid="project-row"][data-slug="throwaway-pilot"]')).toHaveCount(1, {
    timeout: 30_000,
  });

  // delete again, then for good from the Trash: the button stays off until the exact title is typed
  await page
    .locator('[data-testid="project-row"][data-slug="throwaway-pilot"]')
    .getByTestId("project-delete-open")
    .click();
  await page.getByTestId("project-delete").click();
  await expect(page.getByTestId("projects-trash")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("projects-trash").locator("summary").click();
  const again = page.locator('[data-testid="project-trash-row"][data-slug="throwaway-pilot"]');
  await again.getByTestId("project-trash-delete-open").click();
  const forGood = again.getByTestId("project-trash-delete-confirm");
  await expect(forGood).toContainText("can't be undone");
  const go = forGood.getByTestId("project-trash-delete");
  await expect(go).toBeDisabled();
  await forGood.getByTestId("project-trash-delete-title").fill("Throwaway");
  await expect(go).toBeDisabled();
  await forGood.getByTestId("project-trash-delete-title").fill("Throwaway Pilot");
  await go.click();
  await expect(page.locator('[data-testid="project-trash-row"][data-slug="throwaway-pilot"]')).toHaveCount(
    0,
    {
      timeout: 30_000,
    },
  );
  // the demo project is untouched
  await expect(page.locator('[data-testid="project-row"][data-slug="ojousama"]')).toHaveCount(1);
});

test("U: a film from the Projects page: written whole, with the writer and the price confirmed first (free here)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "What's your series about?" })).toBeVisible();
  const create = page.getByTestId("new-series-create");
  await expect(create).toBeDisabled();
  // an idea fills the box; it can be edited
  await page.getByTestId("new-series-idea").first().click();
  const premise = page.getByTestId("new-project-premise");
  await expect(premise).not.toHaveValue("");
  await premise.fill("A night-shift paramedic keeps getting calls from a number disconnected years ago.");
  await page.getByTestId("new-series-type-film").click();
  await expect(page.getByTestId("new-series-type-film")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("new-series-episodes-8")).toHaveCount(0); // a film is one screenplay
  await expect(create).toHaveText("Create");
  await create.click();
  // titled from the idea; a film has no season to plan: straight to writing it
  await expect(page).toHaveURL(/\/projects\/a-night-shift-paramedic-keeps-getting-calls[^/]*\/start$/);
  await expect(page.getByRole("heading", { name: "Start your film" })).toBeVisible();
  await expect(page.getByTestId("start-plan")).toHaveCount(0);
  await expect(page.getByTestId("start-write")).toHaveAttribute("data-state", "now");
  const write = page.getByTestId("write-it");
  await expect(write.getByTestId("write-it-episodes")).toHaveCount(0);
  // its length, set before it is written
  await page.getByTestId("start-runtime-input").fill("90");
  await page.getByTestId("start-runtime-save").click();
  await expect(page.getByTestId("start-runtime")).toContainText("Length saved", { timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("start-runtime-input")).toHaveValue("90");
  await write.getByTestId("write-it-open").click();
  const confirm = page.getByTestId("write-it-confirm");
  await expect(confirm).toContainText("Write the whole film?");
  await expect(confirm.getByTestId("write-it-confirm-price")).toHaveText("free");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0); // nothing ran
  await expect(page.getByTestId("start-writing-row")).toHaveCount(0);
  await write.getByTestId("write-it-open").click();
  await confirm.getByTestId("write-it-confirm-go").click();
  await expect(async () => {
    await page.reload();
    await expect(page.locator('[data-testid="start-writing-row"][data-state="ready"]')).toHaveCount(1, {
      timeout: 1000,
    });
  }).toPass({ timeout: 60_000 });
  await page.goto("/");
  await expect(
    page
      .locator('[data-testid="project-row"]')
      .filter({ hasText: "A night-shift paramedic keeps getting calls" }),
  ).toContainText("Film");
});

test("V: the Bible drafted with Prism, edited and applied where ticked; a draft refined as edited, then discarded (free here)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // the series made in story Q
  await page.goto("/projects/night-counter/start");
  await expect(page.getByTestId("start-bible")).toHaveAttribute("data-state", "now");
  await page.getByTestId("start-bible-open").click();
  await expect(page).toHaveURL(/\/projects\/night-counter\/bible$/);
  const panel = page.getByTestId("bible-ai");
  await expect(panel.getByTestId("bible-ai-draft")).toHaveText(/^Draft the Bible · free with /);
  await panel.getByTestId("bible-ai-draft").click();
  // Prism's draft arrives on its own (no reload), in editable fields
  const review = page.getByTestId("bible-ai-review");
  await expect(review).toBeVisible({ timeout: 30_000 });
  const fields = review.getByTestId("bible-ai-field");
  await expect(fields).toHaveCount(11);
  // keep only the genre, edited: untick the rest
  for (const f of await fields.all())
    if ((await f.getAttribute("data-field")) !== "genre") {
      const box = f.getByRole("checkbox");
      if (await box.isChecked()) await box.uncheck();
    }
  const genre = review.locator('[data-field="genre"]').getByTestId("bible-ai-text");
  await expect(genre).toHaveValue("Test genre for Night Counter.");
  await genre.fill("Kitchen drama with a comic heart");
  const toneBefore = await page.locator('input[name="tone"]').inputValue();
  await review.getByTestId("bible-ai-apply").click();
  await expect(page.locator('input[name="genre"]')).toHaveValue("Kitchen drama with a comic heart", {
    timeout: 30_000,
  });
  await expect(page.locator('input[name="tone"]')).toHaveValue(toneBefore); // not ticked: unchanged
  await expect(review).toHaveCount(0); // applied: the draft is done

  // a new draft, edited, then refined as edited: Prism's revision arrives on its own; the Bible is unchanged
  await panel.getByTestId("bible-ai-draft").click();
  await expect(review).toBeVisible({ timeout: 30_000 });
  await review.locator('[data-field="visualStyle"]').getByTestId("bible-ai-text").fill("Neon over steel.");
  await review.getByTestId("bible-ai-draft-note").fill("Warmer, and mostly Japanese dialogue.");
  await review.getByTestId("bible-ai-draft-refine-go").click();
  await expect(page.getByTestId("bible-ai-review")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('input[name="genre"]')).toHaveValue("Kitchen drama with a comic heart");
  // set it aside: the draft and refine forms come back
  await page.getByTestId("bible-ai-discard").click();
  await expect(page.getByTestId("bible-ai-review")).toHaveCount(0, { timeout: 30_000 });
  await expect(panel.getByTestId("bible-ai-draft")).toBeVisible();
  await expect(page.locator('input[name="tone"]')).toHaveValue(toneBefore);
});

test("W: a character saved to the library is added to another project as its own copy, pictures included", async ({
  page,
}) => {
  test.setTimeout(90_000);
  // Yumeko, in the seeded project: save her to the library from her page
  await page.goto(`${P}/characters`);
  await page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Yumeko" }).first().click();
  await expect(page.getByRole("heading", { name: "Yumeko" })).toBeVisible();
  const toggle = page.getByTestId("library-toggle");
  await expect(toggle).toHaveAttribute("data-saved", "0");
  await toggle.getByTestId("library-toggle-go").click();
  await expect(page.getByTestId("library-toggle")).toHaveAttribute("data-saved", "1", { timeout: 30_000 });
  // the home page lists her under Your characters, linking to her page
  await page.goto("/");
  const card = page.locator('[data-testid="home-character"][data-name="Yumeko"]');
  await expect(card).toBeVisible();
  // a Character is listed with its story
  await expect(card.getByTestId("home-character-label")).toHaveText(
    "Yumeko — お嬢様、僕と結婚してください。",
  );
  await card.getByRole("link").click();
  await expect(page.getByRole("heading", { name: "Yumeko" })).toBeVisible();
  // her own project does not offer her
  await page.goto(`${P}/characters`);
  await expect(page.getByTestId("library-panel").getByTestId("library-character")).toHaveCount(0);

  // the series made in story Q: she is offered, and added as a copy with her pictures
  await page.goto("/projects/night-counter/characters");
  const offered = page.getByTestId("library-character").filter({ hasText: "Yumeko" });
  await expect(offered).toHaveCount(1);
  await expect(offered).toContainText("picture");
  await offered.getByTestId("library-add").click();
  await expect(
    page.locator('a[href^="/projects/night-counter/characters/"]').filter({ hasText: "Yumeko" }),
  ).toHaveCount(1, { timeout: 30_000 });
  await page.locator('a[href^="/projects/night-counter/characters/"]').filter({ hasText: "Yumeko" }).click();
  await expect(page.getByRole("heading", { name: "Yumeko" })).toBeVisible();
  // the copy is this project's own: not the library entry (saving it would be a second, separate entry)
  await expect(page.getByTestId("library-toggle")).toHaveAttribute("data-saved", "0");

  // deleting the seeded project would take her out of the library: the confirmation says so
  await page.goto("/");
  const row = page.locator(`[data-testid="project-row"][data-slug="${P.split("/").pop()}"]`);
  await row.getByTestId("project-delete-open").click();
  await expect(row.getByTestId("project-delete-library")).toContainText(
    "Yumeko leaves your library while it is in the Trash",
  );
});

test("X: Delete moves a picture to the Trash; it comes back with Restore, or is deleted for good from there", async ({
  page,
}) => {
  page.on("dialog", (d) => void d.accept()); // "Delete now" asks the browser to confirm
  await openYumeko(page);
  // a fresh take (free test model), then Delete on it: out of the takes, into the Trash
  const takes = await page.getByTestId("studio-take-thumb").count();
  await priced(page);
  await page.getByTestId("studio-generate").click();
  await finished(page, takes + 1);
  const take = page.getByTestId("studio-take");
  const attempt = await take.getAttribute("data-attempt");
  await take.getByTestId("picture-delete").click();
  await expect(page.locator(`[data-testid="studio-take-thumb"][data-attempt="${attempt}"]`)).toHaveCount(0, {
    timeout: 30_000,
  });

  // on the character's page every picture offers Delete too: another take (the next attempt number)
  await priced(page);
  await page.getByTestId("studio-generate").click();
  await finished(page, takes + 2);
  await page.goto(`${P}/characters`);
  await page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Yumeko" }).first().click();
  await expect(page.getByRole("heading", { name: "Yumeko" })).toBeVisible();
  const generated = page.getByTestId("character-picture").filter({ hasText: "Generated #" });
  await expect(generated.first()).toBeVisible();
  const before = await generated.count();
  const one = generated.first();
  const asset = await one.getAttribute("data-asset");
  await one.getByTestId("picture-delete").click();
  await expect(page.locator(`[data-testid="character-picture"][data-asset="${asset}"]`)).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect(generated).toHaveCount(before - 1);

  // the Trash (in the sidebar, with a count): both are there, 30 days left
  await page.getByRole("link", { name: /^Trash/ }).click();
  await expect(page).toHaveURL(new RegExp(`${P}/trash$`));
  const items = page.getByTestId("trash-item");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText("30 days left");
  // Restore: the picture is back on the character's page
  const back = page.locator(`[data-testid="trash-item"][data-asset="${asset}"]`);
  await back.getByTestId("trash-restore").click();
  await expect(back).toHaveCount(0, { timeout: 30_000 });
  // Delete now: gone for good (after the browser's confirmation)
  await items.first().getByTestId("trash-delete-now").click();
  await expect(page.getByTestId("trash-empty-note")).toBeVisible({ timeout: 30_000 });
  await page.goto(`${P}/characters`);
  await page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Yumeko" }).first().click();
  await expect(page.locator(`[data-testid="character-picture"][data-asset="${asset}"]`)).toHaveCount(1);
});

test("Y: a character is deleted to the Trash, restored, then deleted for good; one the story uses is refused with where", async ({
  page,
}) => {
  page.on("dialog", (d) => void d.accept()); // Delete asks the browser to confirm
  // a character nothing uses yet
  await page.goto(`${P}/characters`);
  await page.locator('input[name="name"]').fill("Extra Waiter");
  await page.getByRole("button", { name: "Create" }).click();
  // Create opens the new character's page
  await expect(page.getByRole("heading", { name: "Extra Waiter" })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("subject-delete-go").click();
  await expect(page).toHaveURL(new RegExp(`${P}/characters$`), { timeout: 30_000 });
  await expect(page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Extra Waiter" })).toHaveCount(
    0,
  );

  // in the Trash: Restore brings them back
  await page.goto(`${P}/trash`);
  const row = page.locator('[data-testid="trash-subject"][data-name="Extra Waiter"]');
  await expect(row).toContainText("Character · 30 days left");
  await row.getByTestId("trash-subject-restore").click();
  await expect(row).toHaveCount(0, { timeout: 30_000 });
  await page.goto(`${P}/characters`);
  await expect(page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Extra Waiter" })).toHaveCount(
    1,
  );

  // deleted again, then for good from the Trash
  await page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Extra Waiter" }).click();
  await page.getByTestId("subject-delete-go").click();
  await expect(page).toHaveURL(new RegExp(`${P}/characters$`), { timeout: 30_000 });
  await page.goto(`${P}/trash`);
  await page
    .locator('[data-testid="trash-subject"][data-name="Extra Waiter"]')
    .getByTestId("trash-subject-delete-now")
    .click();
  await expect(page.locator('[data-testid="trash-subject"][data-name="Extra Waiter"]')).toHaveCount(0, {
    timeout: 30_000,
  });

  // Yumeko is in the story's Shots: her Delete is refused with where she is used
  await page.goto(`${P}/characters`);
  await page.locator(`a[href^="${P}/characters/"]`).filter({ hasText: "Yumeko" }).first().click();
  await page.getByTestId("subject-delete-go").click();
  await expect(page.getByTestId("subject-delete")).toContainText("can't be deleted yet: it is still used in");
  await expect(page.getByRole("heading", { name: "Yumeko" })).toBeVisible();
});

/**
 * A new Character of a story, made on its project's Characters page (the story side: its sheet, Fill in with Prism,
 * Looks). Actors, made on the home page, are their reference pictures only. The sheet tests use their own project, so
 * Prism's requests for them (kept with its Episode 1) never mix into the drama's writing.
 */
async function newStoryCharacter(
  page: import("@playwright/test").Page,
  name: string,
  description: string,
  slug = "cast-room",
) {
  if (slug === "cast-room" && (await page.request.get("/projects/cast-room/characters")).status() === 404) {
    await page.goto("/");
    await page.getByTestId("new-series-title").fill("Cast Room");
    await page.locator("#premise").fill("A drama school in Osaka where every new student hides a secret.");
    await page.getByTestId("new-series-create").click();
    await expect(page).toHaveURL(/\/projects\/cast-room\/start/, { timeout: 30_000 });
  }
  await page.goto(`/projects/${slug}/characters`);
  const form = page.locator("form").filter({ has: page.locator('input[name="name"][required]') });
  await form.locator('input[name="name"]').fill(name);
  await form.locator('textarea[name="description"]').fill(description);
  await form.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible({ timeout: 60_000 });
}

test("Z: a character created on its own from the home page is in Your library, not a project, and joins any project", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("home-cast-tab-actor").click();
  const box = page.getByTestId("new-character");
  await box
    .getByTestId("new-character-prompt")
    .fill("A sharp detective named Aiko Mori, early 30s, short black bob, long charcoal coat.");
  await box.getByTestId("new-character-create").click();
  // it opens on its page, ready for pictures
  await expect(page.getByRole("heading", { name: "Aiko Mori", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // an Actor is always in the library: its page has no library toggle
  await expect(page.getByTestId("library-toggle")).toHaveCount(0);
  // home: under Your actors (made on its own), and the library project is not among Your projects
  await page.goto("/");
  await expect(page.locator('[data-testid="home-actor"][data-name="Aiko Mori"]')).toBeVisible();
  await expect(page.locator('[data-testid="home-character"][data-name="Aiko Mori"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="project-row"]').filter({ hasText: "Your library" })).toHaveCount(
    0,
  );
  // any project adds her
  await page.goto("/projects/night-counter/characters");
  const offered = page.getByTestId("library-character").filter({ hasText: "Aiko Mori" });
  await offered.getByTestId("library-add").click();
  await expect(
    page.locator('a[href^="/projects/night-counter/characters/"]').filter({ hasText: "Aiko Mori" }),
  ).toHaveCount(1, { timeout: 30_000 });
  // as a Character played by her: her pictures are her references (locked, below the Visual Bible), and the
  // Character's own set starts blank
  await page
    .locator('a[href^="/projects/night-counter/characters/"]')
    .filter({ hasText: "Aiko Mori" })
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "Aiko Mori", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("played-by-actor")).toHaveText("Aiko Mori");
  const refs = page.getByTestId("actor-references");
  await expect(
    page.getByRole("heading", { name: "3. Actor references: Aiko Mori", exact: true }),
  ).toBeVisible();
  await expect(refs.getByTestId("actor-references-link")).toBeVisible();
  await expect(refs.getByTestId("actor-reference")).toHaveCount(6);
  // in that order: the actor's references, the Character's own views made from them, then its Visual Bible
  const top = async (id: string) => (await page.getByTestId(id).boundingBox())!.y;
  expect(await top("actor-references")).toBeLessThan(await top("reference-views-start"));
  expect(await top("reference-views-start")).toBeLessThan(await top("visual-bible"));
  await expect(page.getByTestId("actor-hand-back")).toHaveCount(0);
  await expect(page.getByTestId("animated-version")).toHaveCount(0);
  await expect(page.locator('[data-testid="reference-view"][data-state="in_set"]')).toHaveCount(0);
});

test("ZA: a location created on its own from the home page is in Your locations and joins any project", async ({
  page,
}) => {
  await page.goto("/");
  // the character and location boxes sit beside the series box
  await expect(page.getByTestId("home-create-character").getByTestId("new-story-character")).toBeVisible();
  const box = page.getByTestId("new-location");
  await box
    .getByTestId("new-location-prompt")
    .fill("A ballroom called The Gilded Hall, crystal chandeliers, black-and-white marble floor.");
  await box.getByTestId("new-location-create").click();
  // it opens on the library's Locations page, expanded and saved
  const row = page.locator('[data-testid="location-row"][data-name="The Gilded Hall"]');
  await expect(row).toHaveAttribute("open", "", { timeout: 30_000 });
  await expect(row.getByTestId("location-library-toggle")).toHaveAttribute("data-saved", "1");
  await page.goto("/");
  await expect(page.locator('[data-testid="home-location"][data-name="The Gilded Hall"]')).toBeVisible();
  // any project adds a copy from its Locations page
  await page.goto("/projects/night-counter/locations");
  const offered = page.getByTestId("library-location").filter({ hasText: "The Gilded Hall" });
  await offered.getByTestId("library-location-add").click();
  await expect(page.locator('[data-testid="location-row"][data-name="The Gilded Hall"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  // a project's own location goes into the library from its row
  const own = page.locator('[data-testid="location-row"]').first();
  await own.locator(":scope > summary").click();
  await own.getByTestId("location-library-toggle-go").click();
  await expect(own.getByTestId("location-library-toggle")).toHaveAttribute("data-saved", "1", {
    timeout: 30_000,
  });
});

test("ZB: an actor made with photos opens on its own page, in no project: its reference pictures only", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  // the heading's word changes in place; its accessible name stays the same
  await expect(page.getByRole("heading", { name: "What's your series about?" })).toBeVisible();
  await page.getByTestId("home-cast-tab-actor").click();
  const box = page.getByTestId("new-character");
  await box.getByTestId("new-character-prompt").fill("Takumi, late 20s, lean, short black hair swept back.");
  await box.getByTestId("new-character-name").fill("Takumi");
  await box.getByTestId("new-character-photos").setInputFiles([
    { name: "takumi-front.png", mimeType: "image/png", buffer: Buffer.from(portraitFixturePng(768, 1024)) },
    { name: "takumi-side.png", mimeType: "image/png", buffer: Buffer.from(portraitFixturePng(800, 1000)) },
  ]);
  // the advice says how many are best
  await expect(box.getByTestId("new-character-photo-note")).toContainText("2 chosen: 4 or more", {
    timeout: 30_000,
  });
  await box.getByTestId("new-character-create").click();

  // its own page: no project, both photos, and the next step
  await expect(page.getByRole("heading", { name: "Takumi", exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Not part of any project", { exact: true })).toBeVisible();
  await expect(page.getByTestId("character-picture")).toHaveCount(2);
  // an Actor's page is its reference pictures only: no story sheet, nothing to join a project with (a project's
  // Characters choose their Actor under "Played by")
  await expect(page.getByTestId("character-ai")).toHaveCount(0);
  await expect(page.getByTestId("use-in-project")).toHaveCount(0);
  await expect(page.getByTestId("reference-plan")).toBeVisible();
});

test("ZC: a new character's page starts with Fill in with Prism and the reference plan, then applies what Prism wrote", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await newStoryCharacter(
    page,
    "Kenji",
    "Japanese man in his mid-30s, jet-black hair swept back, tailored navy suit.",
  );

  // the empty picture list is not shown; the next steps are: fill in the sheet, then the references and their price
  await expect(page.getByTestId("character-pictures")).toHaveCount(0);
  const ai = page.getByTestId("character-ai");
  // what was typed, whole, at the top
  await expect(ai.getByTestId("character-ai-prompt")).toContainText(
    "Japanese man in his mid-30s, jet-black hair swept back, tailored navy suit.",
  );
  await expect(ai).toContainText("Most of Kenji's sheet is empty.");
  const plan = page.getByTestId("reference-plan");
  await expect(plan.getByTestId("reference-plan-photos")).toHaveText("You have 0 photos.");
  await expect(plan.getByTestId("reference-view")).toHaveCount(6);
  await expect(plan.getByTestId("reference-views-make")).toContainText("Make 6 views · $");

  await ai.getByTestId("character-ai-note").fill("Raised in Kyoto.");
  await ai.getByTestId("character-ai-fill").click();
  // Prism's answer fills in what was empty at once; nothing written is touched
  await expect(ai.getByTestId("character-ai-filled")).toContainText("Personality", { timeout: 60_000 });
  await expect(page.locator('textarea[name="personality"]')).toHaveValue("Test personality for Kenji.");
  await expect(page.locator('textarea[name="description"]').first()).toHaveValue(
    "Japanese man in his mid-30s, jet-black hair swept back, tailored navy suit.",
  );
  // what was written is left to review, unticked (what was empty is filled at once)
  const review = page.getByTestId("character-ai-review");
  await expect(review.locator('[data-testid="character-ai-field"][data-field="role"]')).toHaveCount(0);
  await expect(review.locator('[data-testid="character-ai-field"][data-field="personality"]')).toHaveCount(0);
  const description = review.locator('[data-testid="character-ai-field"][data-field="description"]');
  await expect(description.locator('input[type="checkbox"]')).not.toBeChecked();
  // taking Prism's wording for one of them is a tick and Apply
  await description.locator('input[type="checkbox"]').check();
  await description.getByTestId("character-ai-text").fill("A composed heir, raised in Kyoto.");
  await review.getByTestId("character-ai-apply").click();
  await expect(page.getByTestId("character-ai-review")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('textarea[name="description"]').first()).toHaveValue(
    "A composed heir, raised in Kyoto.",
  );

  // the creator edits the sheet afterwards: Prism offers to bring the rest in line with the edits
  await page.waitForTimeout(2_100);
  await page.locator('textarea[name="personality"]').fill("Quiet, exact, and secretly afraid of his father.");
  await page.getByRole("button", { name: "Save character" }).click();
  const edited = page.getByTestId("character-ai-edited");
  await expect(edited).toContainText("You edited Kenji since Prism's last suggestion", { timeout: 30_000 });
  await expect(page.getByTestId("character-ai-fill")).toHaveText("Refine with Prism");
  await page.getByTestId("character-ai-note").fill("Make his behaviour match the fear.");
  await page.getByTestId("character-ai-fill").click();
  // the edit is kept; Prism's other wording waits in the review, unticked
  await expect(page.getByTestId("character-ai-review")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('textarea[name="personality"]')).toHaveValue(
    "Quiet, exact, and secretly afraid of his father.",
  );
});

test("ZD: a new location opens with Prism filling in its empty fields, beside its reference plan", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const box = page.getByTestId("new-location");
  await box
    .getByTestId("new-location-prompt")
    .fill("A tea room called The Moss Pavilion, tatami floor, open to a moss garden.");
  // left ticked: Prism fills in the details straight after it is made, at the price shown here
  await expect(box.getByTestId("new-location-fill").locator("input")).toBeChecked();
  await expect(box.getByTestId("new-location-fill-price")).toHaveText("· free");
  await box.getByTestId("new-location-create").click();
  const row = page.locator('[data-testid="location-row"][data-name="The Moss Pavilion"]');
  await expect(row).toHaveAttribute("open", "", { timeout: 60_000 });
  const ai = row.getByTestId("location-ai");
  await expect(ai.getByTestId("location-ai-prompt")).toContainText("tatami floor, open to a moss garden");
  // in no story yet, it needs only its main view; its scenes add the rest once it is set in one
  const set = row.getByTestId("location-set");
  await expect(set.getByTestId("location-set-view")).toHaveCount(1);
  await expect(set.locator('[data-testid="location-set-view"][data-view="main"]')).toBeVisible();
  // a library location offers its way into a project, like a library character
  await expect(row.getByTestId("use-in-project")).toContainText("The Moss Pavilion is ready");

  // no button to press: Prism's answer fills in the empty fields on its own
  // (the "filled in" note shows on the one page load that filled them, so the fields themselves are what is checked:
  // a refresh of the page while Prism works can land after that load)
  await expect(row.locator('textarea[name="zones"]')).toHaveValue(
    "Test zones A: one for The Moss Pavilion\nTest zones B: two",
    { timeout: 60_000 },
  );
  await expect(row.locator(":scope > summary")).toContainText("2 zones");
  // the description that was typed stays; Prism's wording of it waits in the review, and can be discarded
  const review = row.getByTestId("location-ai-review");
  await expect(review.locator('[data-testid="location-ai-field"]')).toHaveCount(1);
  await expect(row.locator('textarea[name="description"]')).toHaveValue(
    "A tea room called The Moss Pavilion, tatami floor, open to a moss garden.",
  );
  await review.getByTestId("location-ai-discard").click();
  await expect(row.getByTestId("location-ai-review")).toHaveCount(0, { timeout: 30_000 });
});

test("ZE: a character's page makes the ticked reference views, one by one or all at once, at the exact total shown", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await newStoryCharacter(page, "Haru", "A young chef with a shaved head and a white jacket.");

  // the sheet and the character's details side by side at the top
  const ai = await page.getByTestId("character-ai").boundingBox();
  const sheet = await page.locator('input[name="name"][value="Haru"]').first().boundingBox();
  expect(ai && sheet && sheet.x > ai.x + ai.width / 2).toBe(true);

  await expect(page.getByTestId("reference-view")).toHaveCount(6);
  await expect(page.getByTestId("reference-views-start")).toContainText("Make it first");
  // all six ticked to begin with; the button carries the sum of the six prices shown
  const prices = await page
    .getByTestId("reference-view-price")
    .evaluateAll((ps) => ps.map((p) => Number((p.textContent ?? "").replace("$", ""))));
  expect(prices).toHaveLength(6);
  const sum = Math.round(prices.reduce((a, b) => a + b, 0) * 100) / 100;
  const make = page.getByTestId("reference-views-make");
  await expect(make).toHaveText(`Make 6 views · $${sum.toFixed(2)}`);

  // one by one: none, then only the front
  await page.getByTestId("reference-views-select-all").click();
  await expect(make).toBeDisabled();
  await expect(make).toHaveText("Tick the views to make");
  await page
    .locator('[data-testid="reference-view"][data-view="front"]')
    .getByTestId("reference-view-pick")
    .check();
  await expect(make).toHaveText(`Make the front view · $${prices[0]!.toFixed(2)}`);
  await make.click();
  await expect(page.locator('[data-testid="reference-view"][data-view="front"]')).toHaveAttribute(
    "data-state",
    "making",
    { timeout: 30_000 },
  );
  // the summary says what is going on, and the page keeps itself up to date
  await expect(page.getByTestId("reference-views-progress")).toBeVisible();
  // while a view is being made nothing else can be started (no double requests), and it can be stopped
  await expect(page.getByTestId("reference-views-make")).toBeDisabled();
  await expect(page.getByTestId("reference-views-stop-button")).toBeVisible();
  // this test server has no image provider: the try fails, and the ticks stay as the creator left them
  await expect(page.locator('[data-testid="reference-view"][data-view="front"]')).toHaveAttribute(
    "data-failed",
    "1",
    { timeout: 60_000 },
  );
  await expect(
    page.locator('[data-testid="reference-view"][data-picked="1"]:not([data-view="front"])'),
  ).toHaveCount(0);
  // all at once with no photos: the front goes first, the others wait for it and are made from it
  await page.getByTestId("reference-views-select-all").click();
  await expect(page.getByTestId("reference-views-make")).toHaveText(/Make 6 views/);
  await page.getByTestId("reference-views-make").click();
  // a tracker follows this run view by view until the last one is done
  await expect(page.getByTestId("reference-views-run")).toBeVisible();
  await expect(page.getByTestId("reference-views-run-view")).toHaveCount(6);
  // the front fails here, so the others are never started (and never charged)
  await expect(page.getByTestId("reference-views-note")).toContainText("The front view did not finish", {
    timeout: 60_000,
  });
  await expect(page.getByTestId("reference-views-waiting")).toHaveText("0 waiting");
  await expect(
    page.locator('[data-testid="reference-view"][data-failed="1"]:not([data-view="front"])'),
  ).toHaveCount(0);
});

test("ZG: the views are made with the engine picked beside them, and what is added to the set fills the Visual Bible", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await newStoryCharacter(page, "Isamu", "A tall fisherman with a grey beard and a yellow raincoat.");

  // the panels are numbered in the order they are used
  await expect(page.getByRole("heading", { name: "1. Fill in the sheet with Prism" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "2. Character bible", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "3. Reference generator", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "4. Visual Bible", exact: true })).toBeVisible();
  const plan = page.getByTestId("reference-plan");
  await expect(plan).toContainText("Photos (optional");
  await expect(plan).toContainText("Six views");

  // Prism's suggestion first; another engine re-prices every view before anything starts
  const engine = page.getByTestId("reference-views-engine");
  await expect(engine).toHaveValue("openai-image/gpt-image-2.5-flare");
  await engine.selectOption("mock/mock-image-1");
  await expect(page).toHaveURL(/engine=mock%2Fmock-image-1/);
  await expect(page.getByTestId("reference-views-make")).toHaveText("Make 6 views · free", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("reference-views-total")).toContainText("Free with Mock Image 1");

  // the front view, made with that engine, goes into the set by itself: it was made as the front view
  await expect(page.getByTestId("vb-item-front")).toHaveAttribute("data-done", "false");
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  await expect(front.getByTestId("reference-view-picture")).toBeVisible();
  // the Visual Bible has no make-it links beside its items
  await expect(page.getByTestId("visual-bible").locator('[data-testid^="vb-generate-"]')).toHaveCount(0);
  // what is in the set is what the Visual Bible reads: the front reference, and the canonical identity
  await expect(page.getByTestId("vb-item-front")).toHaveAttribute("data-done", "true");
  await expect(page.getByTestId("vb-item-canonical")).toHaveAttribute("data-done", "true");
  await expect(page.getByTestId("vb-canonical-image")).toBeVisible();
  // the engine stays picked, and the other views are now made from the front view
  await expect(engine).toHaveValue("mock/mock-image-1");
  await expect(page.getByTestId("reference-views-start")).toContainText("made from the front view");
  // the left side says when to pick each engine; the one picked is marked
  await expect(page.getByTestId("reference-engines")).toContainText("Which engine?");
  await expect(
    page.locator('[data-testid="reference-engine"][data-engine="openai-image/gpt-image-2.5-flare"]'),
  ).toContainText("Start here");

  // the other five (more than run at once: the rest wait their turn) each go into the set as they finish
  await page.getByTestId("reference-views-select-all").click();
  await expect(page.getByTestId("reference-views-make")).toHaveText("Make 5 views · free");
  await page.getByTestId("reference-views-make").click();
  await expect(page.locator('[data-testid="vb-view"][data-state="in_set"]')).toHaveCount(6, {
    timeout: 120_000,
  });
  // the run is followed to the last picture (the right profile waits for the left one, which it mirrors)
  await expect(page.getByTestId("reference-views-run-status")).toHaveText("All 5 finished", {
    timeout: 60_000,
  });
  // nothing was left to add by hand, and the Visual Bible makes nothing itself
  await expect(page.getByTestId("reference-views-add-all-button")).toHaveCount(0);
  await expect(page.getByTestId("vb-add-made-button")).toHaveCount(0);
  await expect(page.getByTestId("visual-bible").getByRole("button", { name: /Generate/ })).toHaveCount(0);
  await expect(page.getByTestId("reference-plan-total")).toContainText("The set is complete.");
  for (const key of ["three_quarter", "profile", "full_body"])
    await expect(page.getByTestId(`vb-item-${key}`)).toHaveAttribute("data-done", "true");

  // the front view is always the canonical identity
  const vbFront = page.locator('[data-testid="vb-view"][data-view="front"]');
  await expect(vbFront.getByTestId("canonical-mark")).toHaveText("canonical identity");
  await expect(page.getByTestId("visual-bible").getByTestId("canonical-mark")).toHaveCount(1);
  // the reference set shows all six views, and how to approve (lock) it
  await expect(page.locator('[data-testid^="identity-slot-"]')).toHaveCount(6);
  await expect(page.getByTestId("identity-lock-box")).toContainText("Approve and lock");

  // a view in the set can be made again; the new take is offered beside it, never swapped in by itself
  const step4Front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await step4Front.getByTestId("reference-view-pick").check();
  await expect(page.getByTestId("reference-views-make")).toHaveText("Make the front view · free");
  await page.getByTestId("reference-views-make").click();
  await expect(step4Front.getByTestId("reference-view-use-newer-button")).toBeVisible({ timeout: 90_000 });
  await expect(step4Front).toHaveAttribute("data-state", "in_set");
  const before = await step4Front.getByTestId("reference-view-picture").getAttribute("src");
  // no confirmation: the old picture stays among the Generations, one click away
  await step4Front.getByTestId("reference-view-use-newer-button").click();
  await expect(step4Front.getByTestId("reference-view-use-newer-button")).toHaveCount(0, { timeout: 30_000 });
  const after = await step4Front.getByTestId("reference-view-picture").getAttribute("src");
  expect(after).not.toBe(before);
  // the canonical follows the front view
  await expect(page.getByTestId("vb-canonical-image")).toHaveAttribute("src", after!);
  // every take of a view is an option: the earlier front is one click away
  const options = step4Front.getByTestId("reference-view-takes");
  await expect(options.getByTestId("reference-view-take")).toHaveCount(1);
  // clicking a take shows it large, with the button to use it
  await options.getByTestId("reference-view-take").getByTestId("zoom-open").click();
  const zoom = page.getByTestId("zoom-dialog");
  await expect(zoom.getByTestId("zoom-image")).toBeVisible();
  await zoom.getByTestId("reference-view-take-use").click();
  await expect
    .poll(async () => step4Front.getByTestId("reference-view-picture").getAttribute("src"), {
      timeout: 30_000,
    })
    .toBe(before);
  // a view can be locked in place: it is not offered to make again, and its options are put away
  await step4Front.getByTestId("reference-view-lock").click();
  await expect(step4Front.getByTestId("reference-view-lock")).toHaveAttribute("data-locked", "1", {
    timeout: 30_000,
  });
  await expect(step4Front.getByTestId("reference-view-pick")).toHaveCount(0);
  // its other takes stay listed, each can be used and locked in its place
  await expect(step4Front.getByTestId("reference-view-takes")).toBeVisible();
  // a locked view with a newer take beside it is replaced in one click: the new take goes in, still locked, and the
  // canonical identity follows it (the old picture leaves the set and the Visual Bible)
  const replace = step4Front.getByTestId("reference-view-use-newer-button");
  await expect(replace).toHaveText("Replace with the new take");
  await replace.click();
  await expect
    .poll(async () => step4Front.getByTestId("reference-view-picture").getAttribute("src"), {
      timeout: 30_000,
    })
    .toBe(after);
  await expect(step4Front.getByTestId("reference-view-lock")).toHaveAttribute("data-locked", "1");
  await expect(page.getByTestId("vb-canonical-image")).toHaveAttribute("src", after!);
  // "Use & lock" on the other take (the earlier front): in, locked, and the canonical follows
  await step4Front.getByTestId("reference-view-take-use-lock").first().click();
  await expect
    .poll(async () => step4Front.getByTestId("reference-view-picture").getAttribute("src"), {
      timeout: 30_000,
    })
    .toBe(before);
  await expect(step4Front.getByTestId("reference-view-lock")).toHaveAttribute("data-locked", "1");
  await expect(page.getByTestId("vb-canonical-image")).toHaveAttribute("src", before!);
  // straight from the Generations: the other front take goes into the front view, locked, the canonical with it
  const gen = page.locator(`[data-testid="character-picture"]:has([data-testid="picture-use-lock"])`);
  const frontGen = gen.filter({ hasText: "Use & lock as front" }).first();
  await frontGen.getByTestId("picture-use-lock").click();
  await expect
    .poll(async () => step4Front.getByTestId("reference-view-picture").getAttribute("src"), {
      timeout: 30_000,
    })
    .toBe(after);
  await expect(step4Front.getByTestId("reference-view-lock")).toHaveAttribute("data-locked", "1");
  await expect(page.getByTestId("vb-canonical-image")).toHaveAttribute("src", after!);

  // any picture opens large; from there it can become the front view (the canonical)
  const tqRow = page.locator('[data-testid="reference-view"][data-view="three_quarter"]');
  const tqSrc = await tqRow.getByTestId("reference-view-picture").getAttribute("src");
  await tqRow.getByTestId("zoom-open").click();
  // the row shows the small preview; opened large, the original
  expect(tqSrc).toMatch(/^\/api\/assets\/[0-9a-f-]{36}\/preview$/);
  await expect(page.getByTestId("zoom-dialog").getByTestId("zoom-image")).toHaveAttribute(
    "src",
    tqSrc!.replace(/\/preview$/, ""),
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("zoom-dialog")).toHaveCount(0);
  // the whole picture is shown, never cropped to fit its frame
  await expect(tqRow.getByTestId("reference-view-picture")).toHaveClass(/object-contain/);
  await expect(page.getByTestId("use-as-front-button")).toHaveCount(0);
});

test("ZF: the size of part decides what Prism fills in, and marks the rest optional", async ({ page }) => {
  test.setTimeout(120_000);
  await newStoryCharacter(page, "Doorman", "A hotel doorman in a burgundy coat and white gloves.");

  // every field says what Prism uses it for; a lead needs them all
  const physical = page.locator('[data-testid="sheet-field"][data-field="physicalDescription"]');
  await expect(physical).toContainText("Goes into every picture of them");
  await expect(physical).toContainText("Only what a camera sees");
  await expect(page.locator('[data-testid="sheet-field"][data-optional="1"]')).toHaveCount(0);

  // three sizes, each with its price; a minor part asks Prism for how he looks and what stays the same
  const ai = page.getByTestId("character-ai");
  await expect(ai.getByTestId("character-ai-size-lead")).toBeChecked();
  await expect(ai.getByTestId("character-ai-size-price-minor")).toContainText("free");
  await ai.getByText("Minor part or extra", { exact: true }).click();
  await expect(ai.getByTestId("character-ai-size-minor")).toBeChecked();
  await ai.getByTestId("character-ai-fill").click();
  await expect(ai.getByTestId("character-ai-filled")).toContainText("Continuity rules", { timeout: 60_000 });
  await expect(ai.getByTestId("character-ai-filled")).not.toContainText("Personality");
  // remembered: the page now treats him as a minor part, and the fields he does not need are optional
  await expect(page.getByTestId("character-part-size")).toHaveValue("minor");
  await expect(page.locator('[data-testid="sheet-field"][data-field="personality"]')).toHaveAttribute(
    "data-optional",
    "1",
  );
  await expect(page.locator('textarea[name="personality"]')).toHaveValue("");
});

test("ZH: a character added to the story is merged into the script's character of the same person", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await newStoryCharacter(
    page,
    "Takumi Saionji",
    "Japanese man in his mid-30s, jet-black hair, navy suit.",
    "ojousama",
  );

  // a front view, made and in the set
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await expect(page.getByTestId("reference-views-make")).toHaveText("Make 6 views · free", {
    timeout: 30_000,
  });
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  await page.reload();
  const made = await page.getByTestId("character-picture").first().getAttribute("data-asset");
  expect(made).toBeTruthy();

  // the script's Takumi looks like the same person: the merge is offered at the top, his place in the story named
  const merge = page.getByTestId("merge-character");
  await expect(merge).toBeVisible();
  const into = merge.getByTestId("merge-into");
  const takumi = await into.locator("option", { hasText: /^Takumi \(Antagonist/ }).getAttribute("value");
  await into.selectOption(takumi!);
  await expect(into.locator("option:checked")).toContainText("in the story: 1 Shot");
  await expect(merge.getByTestId("merge-summary")).toContainText("of Takumi Saionji move to Takumi");
  page.once("dialog", (d) => void d.accept());
  await merge.getByTestId("merge-submit").click();

  // the kept character (the story's one) under the chosen name, with the merged pictures; the other is in the Trash
  await expect(page).toHaveURL(new RegExp(`/characters/${takumi}\\?merged=1`), { timeout: 30_000 });
  await expect(page.getByTestId("merged-note")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Takumi Saionji", exact: true })).toBeVisible();
  await expect(page.getByTestId("vb-item-front")).toHaveAttribute("data-done", "true");
  await expect(page.locator('[data-testid="vb-view"][data-view="front"]')).toHaveAttribute(
    "data-state",
    "in_set",
  );
  // the merged character's picture is among the kept one's pictures, and stays there after a new front takes its place
  // in the set (its generation record still names the merged character, who is in the Trash)
  const merged = page.locator(`[data-testid="character-picture"][data-asset="${made}"]`);
  await expect(merged).toBeVisible();
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  // priced with that engine before anything is made (the button shows its price)
  await expect(page.getByTestId("reference-views-make")).toContainText("free", { timeout: 30_000 });
  await page.getByTestId("reference-views-select-all").click();
  const keptFront = page.locator('[data-testid="reference-view"][data-view="front"]');
  await keptFront.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(keptFront.getByTestId("reference-view-use-newer-button")).toBeVisible({ timeout: 60_000 });
  await keptFront.getByTestId("reference-view-use-newer-button").click();
  await expect(keptFront.getByTestId("reference-view-use-newer-button")).toHaveCount(0, { timeout: 30_000 });
  await page.reload();
  await expect(merged).toBeVisible();
  await expect(page.getByTestId("character-picture")).not.toHaveCount(1);

  await page.goto("/projects/ojousama/characters");
  await expect(page.getByRole("link", { name: /^Takumi Saionji \d+ identity refs/ })).toHaveCount(1);
  await expect(page.getByRole("link", { name: /^Takumi \d+ identity refs/ })).toHaveCount(0);

  // the Continuity Lock is explained where it is offered
  await page.goto(`/projects/ojousama/characters/${takumi}`);
  await expect(page.getByTestId("cl-explainer")).toContainText("What is a Continuity Lock?");
});

test("ZI: photos are added on a character's page (chosen or dropped), and the views are then made from them", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.goto("/");
  await page.getByTestId("home-cast-tab-actor").click();
  const box = page.getByTestId("new-character");
  await box
    .getByTestId("new-character-prompt")
    .fill("A tall man in his 40s with a grey beard and a wool coat.");
  await box.getByTestId("new-character-name").fill("Sean");
  await box.getByTestId("new-character-fill").locator("input").uncheck();
  await box.getByTestId("new-character-create").click();
  await expect(page.getByRole("heading", { name: "Sean", exact: true })).toBeVisible({ timeout: 60_000 });

  // step 3 has the upload area; with no photos the views would start from the description
  const upload = page.getByTestId("character-photo-upload");
  await expect(upload.getByTestId("studio-upload-zone")).toContainText("Add reference photos of Sean");
  await expect(page.getByTestId("reference-plan-photos")).toHaveText("You have 0 photos.");
  await expect(page.getByTestId("reference-views-start")).toContainText("made from Sean's description");
  await expect(page.getByTestId("reference-photos")).toHaveCount(0);

  // one chosen, one dropped; both read, shown, then uploaded together
  const photo = await drawnJpeg(page, 1200, 1600, 0);
  await upload.getByTestId("studio-upload-file").setInputFiles({
    name: "sean-front.jpg",
    mimeType: "image/jpeg",
    buffer: photo,
  });
  await dropFiles(page, "character-photo-upload", [
    { name: "sean-side.jpg", mimeType: "image/jpeg", buffer: await drawnJpeg(page, 1200, 1600, 0) },
  ]);
  await listed(page, 2);
  await upload.getByTestId("studio-upload-submit").click();
  await expect(upload.getByTestId("studio-upload-status")).toContainText("2 photos added to Sean", {
    timeout: 30_000,
  });

  // they are Sean's photos now: counted, listed in Pictures, and every view is made from them
  await expect(page.getByTestId("reference-plan-photos")).toHaveText("You have 2 photos.", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("reference-views-start")).toHaveText(
    "Every view is made from your 2 photos.",
  );
  await expect(page.getByTestId("character-picture")).toHaveCount(2);
  await expect(upload.getByTestId("studio-upload-item")).toHaveCount(0);
  // and shown in step 3 as what the views are made from
  await expect(page.getByTestId("reference-photos")).toContainText("Every view is made from these:");
  await expect(page.getByTestId("reference-photo")).toHaveCount(2);
});

test("ZJ: an episode with a script is redrafted whole: priced and confirmed, one proposal, accepted, old one kept (free here)", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.goto("/projects/ojousama/episodes/ep-1/write");
  const redraft = page.getByTestId("redraft-episode");
  await expect(redraft).toContainText("Prism writes a new complete screenplay of this episode");
  await expect(redraft.getByTestId("redraft-price")).toContainText("free");
  // how long the script runs now, and the choice of what the redraft starts from
  await expect(redraft.getByTestId("redraft-runs")).toContainText("The script now runs about");
  await redraft.getByTestId("redraft-fresh").check();
  await redraft.getByTestId("redraft-open").click();
  await expect(page.getByTestId("redraft-confirm")).toContainText("the synopsis");
  await page.getByTestId("redraft-confirm").getByRole("button", { name: "Cancel" }).click();
  await redraft.getByRole("radio", { name: /Keep the story of the current script/ }).check();
  await redraft.getByTestId("redraft-note").fill("End on the contract signing.");
  // nothing runs before the confirmation
  await redraft.getByTestId("redraft-open").click();
  const confirm = page.getByTestId("redraft-confirm");
  await expect(confirm).toContainText("Redraft the whole episode?");
  await expect(confirm.getByTestId("redraft-confirm-price")).toHaveText("free");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByTestId("writing-conversation")).toHaveCount(0);
  await redraft.getByTestId("redraft-open").click();
  await confirm.getByTestId("redraft-go").click();

  // one proposal in the conversation, labelled as the redraft the creator asked for
  const versionA = page.getByTestId("version-A");
  await expect(async () => {
    await page.reload();
    await expect(versionA).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 90_000 });
  const conversation = page.getByTestId("writing-conversation");
  await expect(conversation).toContainText("Redraft the whole episode");
  await expect(conversation).toContainText("End on the contract signing.");
  await expect(conversation).toContainText("Prism redrafted the whole episode in");
  const before = await page
    .getByTestId("revision-history")
    .locator("li")
    .count()
    .catch(() => 0);

  // accepted: it becomes the screenplay, and the old one is a revision that can be restored
  await versionA.getByRole("button", { name: "Accept version A" }).click();
  await expect(conversation).toContainText("Accepted version A", { timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("revision-history").locator("li")).toHaveCount(Math.max(before, 1) + 1);
});

test("ZK: a character created in a project is in the library straight away, on the home page", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/projects/ojousama/characters");
  const form = page.locator("form").filter({ has: page.locator('input[name="name"][required]') });
  await form.locator('input[name="name"]').fill("Haruki Doorman");
  await form.locator('input[name="role"]').fill("Hotel doorman");
  await form.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { name: "Haruki Doorman", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.goto("/");
  await expect(page.locator('[data-testid="home-character"][data-name="Haruki Doorman"]')).toBeVisible();
});

test("ZL: episodes are added in bulk with Prism: priced and confirmed, planned, reviewed, then the ticked ones added (free here)", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // offered on Start from a prompt too, in the season step
  await page.goto("/projects/ojousama/start");
  await expect(page.getByTestId("start-add-episodes").getByTestId("add-episodes-open")).toBeVisible();
  await page.goto("/projects/ojousama/episodes");
  const before = await page.getByTestId("episode-row").count();
  const add = page.getByTestId("add-episodes");
  await add.getByTestId("add-episodes-count").fill("2");
  await add.getByTestId("add-episodes-minutes").fill("20");
  await add.getByTestId("add-episodes-note").fill("The engagement is announced.");
  await expect(add.getByTestId("add-episodes-price")).toContainText("free");
  // nothing runs before the confirmation
  await add.getByTestId("add-episodes-open").click();
  const confirm = page.getByTestId("add-episodes-confirm");
  await expect(confirm).toContainText(`Plan episodes ${before + 1}–${before + 2}?`);
  await expect(confirm).toContainText("20 minutes");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("added-episodes-planning")).toHaveCount(0);
  await add.getByTestId("add-episodes-open").click();
  await confirm.getByTestId("add-episodes-go").click();

  // the ideas come back to review; nothing is added yet
  const ideas = page.getByTestId("added-episodes");
  await expect(async () => {
    await page.reload();
    await expect(ideas).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 90_000 });
  await expect(ideas.getByTestId("added-episode-pick")).toHaveCount(2);
  await expect(page.getByTestId("episode-row")).toHaveCount(before);

  // only the ticked one is added; the other can still be added later
  await ideas.getByTestId("added-episode-pick").nth(1).uncheck();
  await ideas.getByTestId("added-episodes-add").click();
  await expect(page.getByTestId("episode-row")).toHaveCount(before + 1, { timeout: 30_000 });
  await expect(page.getByTestId("episode-row").last()).toContainText("20 min");
  await page.reload();
  await expect(ideas.getByTestId("added-episode-pick").nth(0)).toBeDisabled();
  await expect(ideas.getByTestId("added-episode-pick").nth(1)).toBeEnabled();
  // set aside: the ideas go, the added episode stays
  await ideas.getByTestId("added-episodes-set-aside").click();
  await expect(ideas).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("episode-row")).toHaveCount(before + 1);
});

test("ZM: cover art: shape chosen, priced and confirmed, made without lettering, used as the cover with the title over it", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // in the sidebar under Start from a prompt, and under "Describe it" on the Start page
  await page.goto("/projects/ojousama/start");
  await expect(page.getByTestId("start-cover").getByTestId("cover-none")).toBeVisible();
  await page.getByRole("link", { name: "Cover art", exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/ojousama\/cover$/);
  const cover = page.getByTestId("cover-art");
  await cover.getByTestId("cover-engine").selectOption({ label: "Mock Image 1 (free)" });
  const shapes = cover.getByTestId("cover-shape");
  await expect(shapes.first()).toBeVisible();
  const ratio = (await shapes.last().getAttribute("data-ratio"))!;
  await shapes.last().click();
  await expect(cover.getByTestId("cover-price")).toContainText("free");
  await cover.getByTestId("cover-direction").fill("The two leads under a rainy neon sky.");
  // who and where: the leads are ticked to start; the creator changes it and picks a place
  const picks = cover.getByTestId("cover-cast-pick");
  await expect(picks.first()).toBeChecked();
  const dropped = (await picks.first().getAttribute("data-name"))!;
  await picks.first().uncheck();
  const place = cover.getByTestId("cover-location");
  const placeName = (await place.locator("option").nth(1).textContent())!.replace(/ \(no picture.*$/, "");
  await place.selectOption({ index: 1 });
  // nothing runs before the confirmation
  await cover.getByTestId("cover-make").click();
  const confirm = page.getByTestId("cover-confirm");
  await expect(confirm).toContainText("Make cover art?");
  await expect(confirm).toContainText(`at ${placeName}`);
  await expect(confirm).not.toContainText(dropped);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(cover.getByTestId("cover-take")).toHaveCount(0);
  await cover.getByTestId("cover-make").click();
  await confirm.getByTestId("cover-go").click();

  // while it is made, the big box shows the take being drawn, with how far along it is
  const making = cover.getByTestId("cover-making");
  await expect(making).toBeVisible({ timeout: 30_000 });
  await expect(making.getByTestId("cover-making-percent")).toHaveText(/^\d{1,2}%$/);
  await expect(making.getByTestId("cover-making-stage")).not.toBeEmpty();
  const take = cover.getByTestId("cover-take").first();
  await expect(take).toHaveAttribute("data-status", "succeeded", { timeout: 90_000 });
  await expect(making).toHaveCount(0, { timeout: 30_000 });
  await expect(take).toContainText(`#1 · ${ratio}`);
  // the finished cover fills the big box at once, with its title and the title tools, before it is chosen
  const current = cover.getByTestId("cover-current");
  await expect(current).toBeVisible();
  await expect(cover.getByTestId("cover-design")).toBeVisible();
  await expect(cover.getByTestId("cover-unchosen")).toContainText("Not your cover yet");
  await expect(take.getByTestId("cover-take-current")).toHaveCount(0);
  await take.getByTestId("cover-use").click();
  await expect(cover.getByTestId("cover-unchosen")).toHaveCount(0, { timeout: 30_000 });
  await expect(current).toHaveAttribute("data-title", "お嬢様、僕と結婚してください。", { timeout: 30_000 });
  await expect(take.getByTestId("cover-take-current")).toBeVisible();
  // the title is designed like a DVD cover: a style, a subtitle and a tagline, saved with the cover
  const design = cover.getByTestId("cover-design");
  await expect(current).toHaveAttribute("data-style", "cinematic");
  await design.locator('[data-testid="cover-style"][data-style="bold"]').click();
  await expect(current).toHaveAttribute("data-style", "bold");
  await design.getByTestId("cover-subtitle").fill("Will You Marry Me, My Lady?");
  await design.getByTestId("cover-tagline").fill("One proposal. No conditions.");
  await design.getByTestId("cover-cast-text").fill("Yumeko & Sean");
  // the title and the cast names can be dragged up and down on the cover; a drag does not open the large view
  const dragOn = async (attr: string, dy: number) => {
    const [top, bottom] = (await current.getAttribute(attr))!.split(",").map(Number);
    const at = await current.boundingBox();
    const x = at!.x + at!.width / 2;
    const y = at!.y + (top! + bottom!) / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy / 2, { steps: 4 });
    await page.mouse.move(x, y + dy, { steps: 4 });
    await page.mouse.up();
  };
  await page.setViewportSize({ width: 1280, height: 1100 }); // the whole tall cover in view
  await expect(current).toHaveAttribute("data-title-box", /^\d+,\d+$/);
  await dragOn("data-title-box", 60);
  await expect(design.getByTestId("cover-title-shift")).not.toHaveValue("0");
  await expect(page.getByTestId("cover-zoom-dialog")).toHaveCount(0);
  await dragOn("data-cast-box", -60);
  await expect(design.getByTestId("cover-cast-shift")).not.toHaveValue("0");
  await expect(page.getByTestId("cover-zoom-dialog")).toHaveCount(0);
  // the title's own size, height and colour
  await design.getByTestId("cover-title-scale").fill("120");
  await design.getByTestId("cover-title-shift").fill("10");
  await design.locator('[data-testid="cover-title-color"][data-color="gold"]').click();
  await expect(design.getByTestId("cover-title-reset")).toBeVisible();
  // and the cast line's own size, height and colour
  await design.getByTestId("cover-cast-scale").fill("160");
  await design.getByTestId("cover-cast-shift").fill("-20");
  await design.locator('[data-testid="cover-cast-color"][data-color="gold"]').click();
  await expect(design.getByTestId("cover-cast-reset")).toBeVisible();
  await design.getByTestId("cover-show-credits").uncheck();
  // clicking the cover opens it large, drawn from the original picture with the same design
  await current.getByTestId("cover-zoom-open").click();
  const zoom = page.getByTestId("cover-zoom-dialog");
  await expect(zoom.getByTestId("cover-zoom")).toHaveAttribute("data-style", "bold");
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && r.ok());
  await design.getByTestId("cover-design-save").click();
  await saved;
  // the finished cover downloads as a full-size PNG
  const download = page.waitForEvent("download");
  await design.getByTestId("cover-download").click();
  expect((await download).suggestedFilename()).toBe("ojousama-cover.png");
  await page.reload();
  await expect(cover.getByTestId("cover-current")).toHaveAttribute("data-style", "bold", { timeout: 30_000 });
  await expect(design.getByTestId("cover-subtitle")).toHaveValue("Will You Marry Me, My Lady?");
  await expect(design.getByTestId("cover-tagline")).toHaveValue("One proposal. No conditions.");
  await expect(design.getByTestId("cover-show-credits")).not.toBeChecked();
  await expect(design.getByTestId("cover-cast-text")).toHaveValue("Yumeko & Sean");
  await expect(design.getByTestId("cover-title-scale")).toHaveValue("120");
  await expect(design.getByTestId("cover-title-shift")).toHaveValue("10");
  await expect(design.getByTestId("cover-cast-scale")).toHaveValue("160");
  await expect(design.getByTestId("cover-cast-shift")).toHaveValue("-20");
  await expect(design.locator('[data-testid="cover-cast-color"][data-color="gold"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(design.locator('[data-testid="cover-title-color"][data-color="gold"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
  // change the picture itself: priced and confirmed, made as a new take; the cover stays until chosen
  const edit = cover.getByTestId("cover-edit");
  await expect(edit.getByTestId("cover-edit-make")).toBeDisabled();
  await edit.getByTestId("cover-edit-instruction").fill("Put them under one umbrella.");
  await expect(edit.getByTestId("cover-edit-price")).toContainText("free");
  await edit.getByTestId("cover-edit-make").click();
  const editConfirm = page.getByTestId("cover-edit-confirm");
  await expect(editConfirm.getByTestId("cover-edit-confirm-change")).toHaveText(
    "Put them under one umbrella.",
  );
  await expect(editConfirm.getByTestId("cover-edit-confirm-price")).toHaveText("free");
  await editConfirm.getByTestId("cover-edit-go").click();
  const editedTake = cover.getByTestId("cover-take").filter({ has: page.getByTestId("cover-take-edit-of") });
  await expect(editedTake).toHaveAttribute("data-status", "succeeded", { timeout: 90_000 });
  await expect(editedTake.getByTestId("cover-take-edit-of")).toHaveText("· edit of #1");
  await expect(editedTake.getByTestId("cover-use")).toBeVisible();
  await expect(cover.getByTestId("cover-take")).toHaveCount(2);
  await page.goto("/projects/ojousama/start");
  // the Start page shows only the finished cover: no takes, nothing to make there
  const startCover = page.getByTestId("start-cover");
  await expect(startCover.getByTestId("cover-current")).toHaveAttribute("data-style", "bold");
  await expect(startCover.getByTestId("cover-take")).toHaveCount(0);
  await expect(startCover.getByTestId("cover-make")).toHaveCount(0);
  // and the project's card on the front page shows the same cover
  await page.goto("/");
  const card = page.locator('[data-testid="project-row"][data-slug="ojousama"]');
  await expect(card.getByTestId("project-cover").getByTestId("cover-current")).toHaveAttribute(
    "data-style",
    "bold",
  );
});

test("ZN: pictures are shown as small previews the browser keeps; enlarging one opens the original", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/projects/ojousama/characters");
  await page
    .getByRole("link", { name: /^Takumi/ })
    .first()
    .click();
  const picture = page.getByTestId("character-picture").first();
  await expect(picture).toBeVisible();
  const id = (await picture.getAttribute("data-asset"))!;
  await expect(picture.locator("img")).toHaveAttribute("src", `/api/assets/${id}/preview`);
  // a WebP no larger than 768 px, kept by the browser (a stored picture never changes)
  const preview = await page.request.get(`/api/assets/${id}/preview`);
  expect(preview.status()).toBe(200);
  expect(preview.headers()["content-type"]).toBe("image/webp");
  expect(preview.headers()["cache-control"]).toContain("immutable");
  const size = await page.evaluate(async (url) => {
    const b = await createImageBitmap(await (await fetch(url)).blob());
    return Math.max(b.width, b.height);
  }, `/api/assets/${id}/preview`);
  expect(size).toBeLessThanOrEqual(768);
  // enlarged: the original
  await picture.getByTestId("zoom-open").click();
  await expect(page.getByTestId("zoom-image")).toHaveAttribute("src", `/api/assets/${id}`);
});

test("ZO: a written episode can be rewritten from wherever its script is shown: priced, confirmed, opens on Write", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // the Episodes list: a written episode offers Rewrite, which opens its script at the rewrite panel
  await page.goto("/projects/ojousama/episodes");
  const row = page.locator('[data-testid="episode-row"][data-episode="ep-1"]');
  await row.getByTestId("episode-rewrite").click();
  await expect(page).toHaveURL(/\/projects\/ojousama\/episodes\/ep-1\/script#rewrite$/);
  const panel = page.getByTestId("rewrite-panel");
  await expect(panel).toContainText("It arrives on the episode's Write page as a proposal");
  await expect(panel.getByTestId("redraft-price")).toContainText("free");
  await expect(panel.getByTestId("rewrite-part")).toHaveAttribute(
    "href",
    "/projects/ojousama/episodes/ep-1/write",
  );
  // nothing runs before the confirmation
  await panel.getByTestId("redraft-note").fill("Make the proposal scene funnier.");
  await panel.getByTestId("redraft-open").click();
  const confirm = page.getByTestId("redraft-confirm");
  await expect(confirm.getByTestId("redraft-confirm-price")).toHaveText("free");
  await confirm.getByTestId("redraft-go").click();
  // the new draft opens on the Write page as a proposal; the script changes only when it is accepted
  await expect(page).toHaveURL(/\/projects\/ojousama\/episodes\/ep-1\/write/, { timeout: 30_000 });
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId("writing-conversation")).toContainText("Make the proposal scene funnier.", {
      timeout: 1000,
    });
  }).toPass({ timeout: 90_000 });
  // once written, the new draft is announced wherever the episode is listed, with how long it runs, and opens it
  const ready = page.locator(
    '[data-testid="episode-row"][data-episode="ep-1"] [data-testid="waiting-draft"]',
  );
  await expect(async () => {
    await page.goto("/projects/ojousama/episodes");
    await expect(ready).toHaveAttribute("data-state", "ready", { timeout: 1000 });
  }).toPass({ timeout: 90_000 });
  await expect(ready).toContainText(/New draft ready to review \(about \d+ min · \d+ scenes?\)/);
  await page.goto("/projects/ojousama/episodes/ep-1/script");
  await expect(page.getByTestId("script-waiting-draft")).toContainText("only when you accept it");
  await page.goto("/projects/ojousama/start");
  const startRow = page.locator('[data-testid="start-writing-row"]').first();
  await expect(startRow.getByTestId("start-writing-runs")).toContainText(/about \d+ min/);
  await startRow.getByTestId("waiting-draft-review").click();
  await expect(page).toHaveURL(/\/episodes\/ep-1\/write\?session=/);
  await expect(page.getByTestId("writing-conversation")).toContainText("Make the proposal scene funnier.");
});

test("ZP: an anime version of a Character is made on its page, drawn in the style written, from its actor's photos", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // the actor Sean (two photos, from ZI): his page is his pictures only, with no anime function
  await page.goto("/");
  await page.locator('[data-testid="home-actor"][data-name="Sean"] a').first().click();
  await expect(page.getByRole("heading", { name: "Sean", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("animated-version")).toHaveCount(0);
  // the drama's Sean is played by him: his photos become Sean's references
  await page.goto("/projects/ojousama/characters");
  await page
    .getByRole("link", { name: /^Sean\b(?! \()/ })
    .first()
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "Sean", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const real = page.url();
  // the anime version is made on the Character's page, below its Visual Bible
  const make = page.getByTestId("animated-version");
  await expect(make).toContainText("Sean and their pictures stay as they are");
  await make.getByTestId("animated-version-style").fill("anime");
  await make.getByTestId("animated-version-create").click();

  // a new character, drawn as anime, with Sean's likeness from his photos
  await expect(page.getByRole("heading", { name: "Sean (anime)", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  expect(page.url()).not.toBe(real);
  const animated = page.getByTestId("animated-character");
  await expect(animated.getByTestId("animated-style")).toHaveText("anime");
  await expect(animated.getByTestId("animated-likeness")).toHaveText("Sean");
  // his own photos
  await expect(page.getByTestId("reference-views-start")).toHaveText(
    /^Every view is made from Sean's (photo|\d+ photos), drawn as anime\.$/,
  );

  // its front view is made from those photos (free here) and goes into its own set
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await expect(page.getByTestId("reference-views-make")).toHaveText("Make 6 views · free", {
    timeout: 30_000,
  });
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });

  // the style can be changed (new pictures only); the real Sean is unchanged
  await animated.getByTestId("animated-style-input").fill("3D animated film");
  await animated.getByTestId("animated-style-save").click();
  await expect(animated.getByTestId("animated-style")).toHaveText("3D animated film", { timeout: 30_000 });
  await page.goto(real);
  await expect(page.getByTestId("animated-version")).toBeVisible();
  await expect(page.getByTestId("animated-character")).toHaveCount(0);
  // played by the actor Sean: his references are shown below the Visual Bible, locked, in place of the maker
  const played = page.getByTestId("played-by");
  await played.getByTestId("played-by-select").selectOption({ label: "Sean" });
  await played.getByTestId("played-by-link").click();
  await expect(played.getByTestId("played-by-actor")).toHaveText("Sean", { timeout: 30_000 });
  await expect(page.getByTestId("actor-references")).toBeVisible();
});

test("ZQ: the front page's cover box starts a project and opens its Cover art with the description filled in", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/");
  const box = page.getByTestId("new-cover");
  await expect(box).toContainText("Create cover art");
  await box.getByTestId("new-cover-title").fill("Rain Proposal");
  await box.getByTestId("new-cover-direction").fill("Two leads back to back under a rainy neon sky.");
  await box.getByTestId("new-cover-go").click();
  // a new project, straight on its Cover art page; nothing is made until the price is seen and confirmed there
  await expect(page).toHaveURL(/\/projects\/rain-proposal[^/]*\/cover\?direction=/, { timeout: 30_000 });
  const cover = page.getByTestId("cover-art");
  await expect(cover.getByTestId("cover-direction")).toHaveValue(
    "Two leads back to back under a rainy neon sky.",
  );
  await expect(cover.getByTestId("cover-none")).toBeVisible();
  await expect(cover.getByTestId("cover-take")).toHaveCount(0);
  await expect(cover.getByTestId("cover-make")).toBeVisible();
  // and it is one of the projects on the front page
  await page.goto("/");
  await expect(page.locator('[data-testid="project-row"]').filter({ hasText: "Rain Proposal" })).toHaveCount(
    1,
  );
});

test("ZR: Characters are played by Actors: an actor made from a character, and an actor's photos lent to another", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const open = async (name: string) => {
    await page.goto("/projects/ojousama/characters");
    // not a numbered copy ("Takumi (2)") another test made
    await page
      .getByRole("link", { name: new RegExp(`^${name}\\b(?! \\(\\d)`) })
      .first()
      .click();
    // (an earlier test may have filled in a family name)
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(`^${name}`) })).toBeVisible({
      timeout: 30_000,
    });
  };
  // Yumeko of the drama becomes an actor of the library, and is played by it; she keeps everything she has
  await open("Yumeko");
  const played = page.getByTestId("played-by");
  await expect(played).toHaveAttribute("data-actor", "");
  await played.getByTestId("played-by-make").click();
  await expect(played.getByTestId("played-by-actor")).toHaveText("Yumeko", { timeout: 30_000 });
  // the actor's page lists the role with its story
  await played.getByTestId("played-by-actor").click();
  await expect(page.getByText("Actor · in your library, not part of any project")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("actor-plays-role")).toHaveText(
    /^Yumeko.* — お嬢様、僕と結婚してください。$/,
  );
  await page.goto("/");
  await expect(page.locator('[data-testid="home-actor"][data-name="Yumeko"]')).toBeVisible();

  // Takumi is played by the actor Sean (two photos, from ZI): Sean's photos become Takumi's references
  await open("Takumi");
  await played.getByTestId("played-by-select").selectOption({ label: "Sean" });
  await played.getByTestId("played-by-link").click();
  await expect(played.getByTestId("played-by-actor")).toHaveText("Sean", { timeout: 30_000 });
  await expect(page.getByTestId("reference-views-start")).toContainText("Every view is made from your", {
    timeout: 30_000,
  });
  // linking again brings in nothing twice
  const pictures = page.getByRole("heading", { level: 2, name: /^\d\. Generations \(\d+\)$/ });
  const count = await pictures.textContent();
  await played.getByTestId("played-by-refresh").click();
  await page.waitForLoadState("networkidle");
  await page.reload();
  await expect(pictures).toHaveText(count!);
  // unlinked: no actor, and the pictures stay
  page.once("dialog", (d) => void d.accept());
  await played.getByTestId("played-by-unlink").click();
  await expect(played).toHaveAttribute("data-actor", "", { timeout: 30_000 });
  await expect(page.getByTestId("reference-views-start")).toContainText("Every view is made from your");
});

test("ZS: a character is created from the home page in a story, played by an actor, in an anime style", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/");
  // the home page's cast box opens on Character; Actor is the other tab
  const box = page.getByTestId("new-story-character");
  await expect(box).toContainText("Create a character");
  await box
    .getByTestId("new-story-character-project")
    .selectOption({ label: "お嬢様、僕と結婚してください。" });
  await box.getByTestId("new-story-character-name").fill("Sean Court");
  await box.getByTestId("new-story-character-description").fill("A transfer student and former sprinter.");
  await box.getByTestId("new-story-character-actor").selectOption({ label: "Sean" });
  await box.getByTestId("new-story-character-style").fill("90s sports anime, bold ink lines, cel shading");
  await box.getByTestId("new-story-character-create").click();

  // its page: in the story, played by the actor Sean (his photos are its references), drawn in that style
  await expect(page).toHaveURL(/\/projects\/ojousama\/characters\//, { timeout: 30_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Sean Court", exact: true })).toBeVisible();
  await expect(page.getByTestId("played-by-actor")).toHaveText("Sean");
  // its art style is part of its Character bible
  await expect(page.getByTestId("character-art-style")).toHaveValue(
    "90s sports anime, bold ink lines, cel shading",
  );
  await expect(page.getByTestId("reference-views-start")).toHaveText(
    /^Every view is made from your \d+ photos, drawn as 90s sports anime, bold ink lines, cel shading\.$/,
  );
  // and it is one of Your characters on the home page, with its story
  await page.goto("/");
  await expect(
    page
      .locator('[data-testid="home-character"][data-name="Sean Court"]')
      .getByTestId("home-character-label"),
  ).toHaveText("Sean Court — お嬢様、僕と結婚してください。");
});

test("ZT: an anime character played by an actor makes each view by redrawing the actor's matching view", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // the actor Sean (photos only, from ZI) gets his front view, made on his own page (free here)
  await page.goto("/");
  await page.locator('[data-testid="home-actor"][data-name="Sean"] a').first().click();
  await expect(page.getByRole("heading", { name: "Sean", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  const actorFront = page.locator('[data-testid="reference-view"][data-view="front"]');
  if ((await actorFront.getAttribute("data-state")) !== "in_set") {
    await page.getByTestId("reference-views-select-all").click();
    await actorFront.getByTestId("reference-view-pick").check();
    await page.getByTestId("reference-views-make").click();
    await expect(actorFront).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  }

  // a new anime character in a story, played by Sean: his front view comes with it, as the front view it is
  await page.goto("/");
  const box = page.getByTestId("new-story-character");
  await box
    .getByTestId("new-story-character-project")
    .selectOption({ label: "お嬢様、僕と結婚してください。" });
  await box.getByTestId("new-story-character-name").fill("Sean Slam");
  await box
    .getByTestId("new-story-character-description")
    .fill("A power forward with a sprinter's first step.");
  await box.getByTestId("new-story-character-actor").selectOption({ label: "Sean" });
  await box.getByTestId("new-story-character-style").fill("90s basketball anime");
  await box.getByTestId("new-story-character-create").click();
  await expect(page.getByRole("heading", { level: 1, name: "Sean Slam", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("played-by-actor")).toHaveText("Sean");
  // its views start from the actor's locked references, not from photos: none of his photos is shown as its own
  await expect(page.getByTestId("reference-from-actor")).toContainText(
    "Each view starts from Sean's matching locked reference above, redrawn as 90s basketball anime.",
  );
  await expect(page.getByTestId("reference-photo")).toHaveCount(0);
  await expect(page.getByTestId("character-art-style")).toHaveValue("90s basketball anime");
  // its sections, in order: Actor references, Reference generator, then the Visual Bible; no separate approval panel
  await expect(page.getByRole("heading", { name: "3. Actor references: Sean", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "4. Reference generator", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^\d\. Visual Bible$/ })).toBeVisible();
  await expect(page.getByTestId("identity-lock-box")).toHaveCount(0);
  await expect(page.getByTestId("animated-version")).toHaveCount(0);
  await expect(page.getByTestId("animated-character")).toHaveCount(0);
  await expect(page.getByTestId("reference-views-start")).toHaveText(
    "1 of the views is the actor's matching view, redrawn as 90s basketball anime: the same pose, angle and framing. The others are made from the photos. Tip: make one view first, any one you like; the others then match its look.",
    { timeout: 30_000 },
  );

  // an engine is chosen by clicking its card too (the suggested one is listed first)
  await page
    .locator('[data-testid="reference-engine"][data-engine="mock/mock-image-lite"]')
    .getByTestId("reference-engine-choose")
    .click();
  await expect(page.getByTestId("reference-views-engine")).toHaveValue("mock/mock-image-lite", {
    timeout: 30_000,
  });
  await expect(
    page.locator('[data-testid="reference-engine"][data-engine="mock/mock-image-lite"]'),
  ).toHaveAttribute("data-chosen", "1");
  // its front view is the actor's front, redrawn, and goes into its own set
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  // with a view of its own in its style, the next ones match it
  await page.reload();
  await expect(page.getByTestId("reference-views-start")).toContainText(
    "Each also matches Sean Slam's views made so far, so they look like one drawing.",
    { timeout: 30_000 },
  );
});

test("ZU: a new character is made from a character's canonical references, each view redrawn from the matching one", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // a character of the story with its front view in its set (made free here, from its description)
  await page.goto("/");
  const box = page.getByTestId("new-story-character");
  await box
    .getByTestId("new-story-character-project")
    .selectOption({ label: "お嬢様、僕と結婚してください。" });
  await box.getByTestId("new-story-character-name").fill("Ren Kaido");
  await box.getByTestId("new-story-character-description").fill("A tall point guard with a buzz cut.");
  await box.getByTestId("new-story-character-create").click();
  await expect(page.getByRole("heading", { level: 1, name: "Ren Kaido", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });

  // below its Visual Bible: its canonical references, and a new character made from them
  await page.reload();
  const section = page.getByTestId("animated-version");
  await expect(section.locator('[data-testid="canonical-view"][data-view="front"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(section.getByTestId("canonical-view")).toHaveCount(1);
  await expect(section).toContainText("Each of its views is made by redrawing the matching view above");
  await section.getByTestId("animated-version-style").fill("anime");
  await section.getByTestId("animated-version-create").click();

  // the new character borrows the front view (same file, never deleted from here) and redraws it
  await expect(page.getByRole("heading", { level: 1, name: "Ren Kaido (anime)", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("animated-likeness")).toHaveText("Ren Kaido");
  await expect(page.getByTestId("reference-views-start")).toHaveText(
    "1 of the views is Ren Kaido's matching view, redrawn as anime: the same pose, angle and framing. The others are made from the photos. Tip: make one view first, any one you like; the others then match its look.",
  );
  // the original's front stays the original's: shown locked as its reference, never among this one's own pictures
  const source = page.getByTestId("actor-references");
  await expect(page.getByRole("heading", { name: "3. References: Ren Kaido", exact: true })).toBeVisible();
  await expect(source.locator('[data-testid="actor-reference"][data-view="front"]')).toHaveAttribute(
    "data-state",
    "made",
  );
  await expect(page.getByTestId("picture-borrowed")).toHaveCount(0);
  await expect(page.getByTestId("reference-from-actor")).toContainText("From Ren Kaido's references");
  await expect(page.getByTestId("animated-bring-views")).toHaveCount(0);
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await page.getByTestId("reference-views-select-all").click();
  const animeFront = page.locator('[data-testid="reference-view"][data-view="front"]');
  await animeFront.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(animeFront).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  // the original keeps its front view
  await page.getByTestId("animated-likeness").click();
  await expect(page.locator('[data-testid="reference-view"][data-view="front"]')).toHaveAttribute(
    "data-state",
    "in_set",
    { timeout: 30_000 },
  );
});

test("ZV: a second character in the same art style matches the cast's style in its first view", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // after ZT: Sean Slam (played by the actor Sean, "90s basketball anime") has his own front view
  await page.goto("/");
  const box = page.getByTestId("new-story-character");
  await box
    .getByTestId("new-story-character-project")
    .selectOption({ label: "お嬢様、僕と結婚してください。" });
  await box.getByTestId("new-story-character-name").fill("Ren Slam");
  await box.getByTestId("new-story-character-description").fill("A point guard who never stops talking.");
  await box.getByTestId("new-story-character-actor").selectOption({ label: "Sean" });
  await box.getByTestId("new-story-character-style").fill("90s basketball anime");
  await box.getByTestId("new-story-character-create").click();
  await expect(page.getByRole("heading", { level: 1, name: "Ren Slam", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // its Character bible names the style the rest of the cast is drawn in
  await expect(page.getByTestId("character-art-style-cast")).toContainText(
    "Sean Slam is drawn as “90s basketball anime”",
  );
  // nothing of its own yet: its first view matches Sean Slam's style (the style only)
  await expect(page.getByTestId("reference-views-start")).toContainText(
    "The first one matches the style of Sean Slam's pictures (the style only, not the face)",
    { timeout: 30_000 },
  );
  // made with that example (the server accepts it as another character's own picture in this project)
  await page.getByTestId("reference-views-engine").selectOption("mock/mock-image-1");
  await page.getByTestId("reference-views-select-all").click();
  const front = page.locator('[data-testid="reference-view"][data-view="front"]');
  await front.getByTestId("reference-view-pick").check();
  await page.getByTestId("reference-views-make").click();
  await expect(front).toHaveAttribute("data-state", "in_set", { timeout: 60_000 });
  // then its own front leads the next ones
  await page.reload();
  await expect(page.getByTestId("reference-views-start")).toContainText(
    "Each also matches Ren Slam's views made so far",
    { timeout: 30_000 },
  );

  // a style written in a character's description, with its Art style empty: the Character bible offers it
  await newStoryCharacter(page, "Kai", "A swimmer from Okinawa.\nVisual style: soft watercolour.");
  await expect(page.getByTestId("character-art-style-written")).toContainText(
    "Empty, but its description says “soft watercolour”",
  );
});

test("ZW: the Character bible and the story Bible save as you type, and the last change can be undone", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // Kai (from ZV), in the Cast Room: the art style is typed and never "saved" by hand
  await page.goto("/projects/cast-room/characters");
  await page
    .getByRole("link", { name: /^Kai\b/ })
    .first()
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "Kai", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const style = page.getByTestId("character-art-style");
  await style.fill("soft watercolour");
  await expect(page.getByTestId("autosave-saved").first()).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(style).toHaveValue("soft watercolour", { timeout: 30_000 });
  // a second change, then undone: the one before comes back, saved
  await style.fill("ink wash");
  await expect(page.getByTestId("autosave-undo").first()).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("autosave-undo").first().click();
  await expect(style).toHaveValue("soft watercolour");
  await expect(page.getByTestId("autosave-saved").first()).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(style).toHaveValue("soft watercolour", { timeout: 30_000 });

  // the story Bible too
  await page.goto("/projects/cast-room/bible");
  const visual = page.locator('textarea[name="visualStyle"]');
  await visual.fill("Hand-drawn watercolour, soft daylight.");
  await expect(page.getByTestId("autosave-saved").first()).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(visual).toHaveValue("Hand-drawn watercolour, soft daylight.", { timeout: 30_000 });
});

test("ZX: with the browser's dialogs blocked, a confirmation is asked in the page instead of doing nothing", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await newStoryCharacter(page, "Temp Extra", "A passer-by in a grey coat.");
  // no dialog handler: the browser answers "no" at once, as when the creator blocked this page's dialogs
  await page.getByTestId("subject-delete-go").click();
  const ask = page.getByTestId("action-confirm");
  await expect(ask).toBeVisible({ timeout: 10_000 });
  await expect(ask).toContainText("Move Temp Extra to the Trash?");
  await ask.getByTestId("action-confirm-cancel").click();
  await expect(ask).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Temp Extra", exact: true })).toBeVisible();
  // asked again and confirmed in the page: it goes to the Trash
  await page.getByTestId("subject-delete-go").click();
  await page.getByTestId("action-confirm").getByTestId("action-confirm-yes").click();
  await expect(page.getByRole("heading", { level: 1, name: "Temp Extra", exact: true })).toHaveCount(0, {
    timeout: 30_000,
  });
});

test("ZY: every new episode draft is accepted together in one click, after a confirmation that lists them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // the series written in M: its drafts still wait for review
  await page.goto("/projects/night-counter/start");
  const waiting = page.locator('[data-testid="start-writing-row"][data-state="ready"]');
  const n = await waiting.count();
  expect(n).toBeGreaterThanOrEqual(2);
  const all = page.getByTestId("start-accept-all");
  await expect(all).toHaveText(`Accept all ${n} new drafts`);
  // the confirmation names each episode and how long its draft runs; nothing happens on Cancel
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await all.click();
  await expect.poll(() => asked).toContain(`Accept all ${n} new drafts?`);
  expect(asked).toMatch(/\d+\. about \d+ min · \d+ scenes?/);
  await expect(waiting).toHaveCount(n);
  page.once("dialog", (d) => void d.accept());
  await all.click();
  await expect(async () => {
    await page.reload();
    await expect(waiting).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 60_000 });
  await expect(page.locator('[data-testid="start-writing-row"][data-state="written"]')).toHaveCount(6);
  await expect(page.getByTestId("start-accept-all")).toHaveCount(0);
  // written here, its scenes come from its scripts: the next step gets them ready to film (Prism's own reading of a
  // script, which adds scenes of its own, is not offered here), and Import Story says what it would do
  await expect(page.getByTestId("start-analyze")).toHaveCount(0);
  await expect(page.getByTestId("start-next")).toContainText("Get each episode ready to film");
  await expect(page.getByTestId("start-prepare")).toHaveAttribute(
    "href",
    "/projects/night-counter/prepare?ep=ep-1",
  );
  await page.goto("/projects/night-counter/story");
  await expect(page.getByTestId("story-episode-note")).toContainText("Next step");
});

test("ZZ: an episode is got ready to film: its places become locations and its speakers characters, in one free click", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // reached from the Episodes list
  await page.goto("/projects/ojousama/episodes");
  await page
    .locator('[data-testid="episode-row"][data-episode="ep-1"]')
    .getByTestId("episode-prepare")
    .click();
  await expect(page).toHaveURL(/\/projects\/ojousama\/prepare\?ep=ep-1$/);
  // a step that is already done is folded away (the next one is the one in front): it opens again with Show
  const unfold = async (n: number) => {
    const step = page.locator(`#prep-${n}`);
    await expect(step).toBeVisible();
    if ((await step.getAttribute("open")) === null) {
      await expect(step).toHaveAttribute("data-done", "true");
      await step.getByTestId("fold-toggle").click();
    }
    await expect(step).toHaveAttribute("open", "");
  };
  await unfold(1);
  const form = page.getByTestId("prep-form");
  const places = form.getByTestId("prep-place");
  await expect(places.first()).toBeVisible();
  const placeCount = await places.count();
  // every place is offered as something; a new one can be renamed
  const firstNew = form.locator('[data-testid="prep-place"]:has([data-testid="prep-place-name"])').first();
  const renamed = (await firstNew.count()) > 0;
  if (renamed) await firstNew.getByTestId("prep-place-name").fill("Ojousama place (test)");
  const people = form.getByTestId("prep-person");
  const peopleCount = await people.count();
  await expect(form.getByTestId("prep-summary")).toContainText("free, nothing is generated");
  await form.getByTestId("prep-apply").click();
  await expect(page.getByTestId("prep-done")).toHaveText(/scenes? placed and \d+ lines? linked/, {
    timeout: 30_000,
  });

  // every scene now has its place: step 1 is done when everyone with lines enough is a character too
  const step1 = page.getByTestId("prep-step").first();
  await expect(step1).toContainText(/(\d+)\/\1 scenes placed/, { timeout: 30_000 });
  // what each place and person still needs, with a link to make it
  await unfold(2);
  const pictured = page.getByTestId("prep-pictures");
  if (renamed) await expect(pictured).toContainText("Ojousama place (test)");
  await expect(page.getByTestId("prep-location").first()).toBeVisible();
  if (peopleCount > 0) await expect(page.getByTestId("prep-character").first()).toBeVisible();
  // the choices now show as set
  await expect(places).toHaveCount(placeCount);
  await expect(places.first()).toContainText("set to");
  await expect(page.getByTestId("prep-breakdown")).toHaveAttribute(
    "href",
    "/projects/ojousama/episodes/ep-1/breakdown",
  );
  // every link on the page opens a page
  const hrefs = await page
    .locator("main a[href^='/projects/ojousama/']")
    .evaluateAll((as) => [...new Set(as.map((a) => a.getAttribute("href")!))]);
  expect(hrefs.length).toBeGreaterThan(3);
  for (const href of hrefs) expect((await page.request.get(href)).status(), href).toBe(200);
  // a place's link opens its location, unfolded
  await page.getByTestId("prep-location").first().getByRole("link").click();
  await expect(page.locator('[data-testid="location-row"][open]')).toHaveCount(1);
});

test("ZZA: a location's sheet saves as you type, and the Reference Studio shows what its pictures are drawn from", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // an unlocked location
  await page.goto("/projects/ojousama/locations");
  const row = page
    .locator('[data-testid="location-row"]')
    .filter({ has: page.locator("summary").getByText("open", { exact: true }) })
    .first();
  const name = (await row.getAttribute("data-name"))!;
  const id = (await row.getAttribute("id"))!.replace(/^location-/, "");
  const brief = page.getByTestId("studio-location-brief");
  // the description is typed on the location's page and never "saved" by hand
  await page.goto(`/projects/ojousama/locations?open=${id}`);
  const sheet = page.locator(`#location-${id}`).getByTestId("location-sheet");
  const description = sheet.locator('textarea[name="description"]');
  // typed once the sheet is interactive: what is typed before the page has hydrated is never seen by the autosave
  // (React has put its props on the form by then)
  await expect
    .poll(() => sheet.evaluate((el) => Object.keys(el).some((k) => k.startsWith("__reactProps$"))), {
      timeout: 30_000,
    })
    .toBe(true);
  await description.fill("A sunlit gym with worn wooden floors and a scoreboard over the far wall.");
  await description.blur();
  // saved in the background: give it a moment before leaving the page (leaving at once can cancel the save)
  await page.waitForTimeout(2_500);
  await expect(async () => {
    await page.reload();
    await expect(page.locator(`#location-${id}`).locator('textarea[name="description"]')).toHaveValue(
      "A sunlit gym with worn wooden floors and a scoreboard over the far wall.",
      { timeout: 1000 },
    );
  }).toPass({ timeout: 30_000 });
  // the studio shows it as what every picture of the place is drawn from, with a link back to change it
  await page.goto(`/projects/ojousama/studio?subject=location:${id}`);
  await expect(brief).toHaveAttribute("data-described", "true");
  await expect(brief).toContainText(`Every picture of ${name} is drawn from:`);
  await expect(brief).toContainText("worn wooden floors");
  await expect(brief.getByTestId("studio-location-edit")).toHaveAttribute(
    "href",
    `/projects/ojousama/locations?open=${id}#location-${id}`,
  );
});

test("ZZB: a location's four pictures are made together: the main view first, the others from it, each shown with its progress, then kept", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/projects/ojousama/locations");
  // an unlocked location with no main view yet, whose script needs more than its main view
  const id = await freshLocation(page);
  await page.goto(`/projects/ojousama/locations?open=${id}`);
  const set = page.locator(`#location-${id}`).getByTestId("location-set");
  const total = await set.getByTestId("location-set-view").count();
  expect(total).toBeGreaterThanOrEqual(2);
  // every picture not made yet is ticked to start; one click makes them all, after one confirmation
  await set.getByTestId("location-set-all").click();
  await set.getByTestId("location-set-engine").selectOption({ label: "Mock Image 1 (test pattern)" });
  const make = set.getByTestId("location-set-make");
  await expect(make).toHaveText(/^Make (all )?\d+ pictures? · free$/);
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await make.click();
  await expect.poll(() => asked).toContain("The main view is made first; the others are made from it.");
  // the main view is drawn first, with its progress; the others wait for it
  await expect(set.locator('[data-view="main"]')).toHaveAttribute("data-state", /making|done/, {
    timeout: 30_000,
  });
  await expect(set.getByTestId("location-set-message")).toContainText("Making the main view");
  // then all four are made, and kept in the Visual Bible (no click to add them)
  await expect(async () => {
    await page.reload();
    await expect(
      page.locator(`#location-${id}`).locator('[data-testid="location-set-view"][data-state="done"]'),
    ).toHaveCount(total, {
      timeout: 1000,
    });
  }).toPass({ timeout: 120_000 });
  await expect(page.locator(`#location-${id}`).getByTestId("location-set-make")).toHaveText(
    "Tick the pictures to make",
  );
  // one view made again replaces its picture (the old one stays among the pictures made)
  const establishing = page
    .locator(`#location-${id}`)
    .locator('[data-testid="location-set-view"]:not([data-view="main"])')
    .first();
  const view = (await establishing.getAttribute("data-view"))!;
  const before = (await establishing.getAttribute("data-asset"))!;
  await establishing.getByTestId("location-set-tick").check();
  await page
    .locator(`#location-${id}`)
    .getByTestId("location-set-engine")
    .selectOption({ label: "Mock Image 1 (test pattern)" });
  await expect(establishing).toContainText("made again, it replaces this one");
  let again = "";
  page.once("dialog", (d) => {
    again = d.message();
    void d.accept();
  });
  await page.locator(`#location-${id}`).getByTestId("location-set-make").click();
  await expect.poll(() => again).toContain("replaces the current one");
  const same = page
    .locator(`#location-${id}`)
    .locator(`[data-testid="location-set-view"][data-view="${view}"]`);
  await expect(async () => {
    await page.reload();
    await expect(same).toHaveAttribute("data-state", "done", { timeout: 1000 });
    expect(await same.getAttribute("data-asset")).not.toBe(before);
  }).toPass({ timeout: 90_000 });
  await expect(page.locator(`#location-${id}`).getByTestId("location-set-made-picture")).toHaveCount(0);
});

test("ZZC: a picture of a location already made becomes its main view, and the other pictures are made from it in bulk", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/projects/ojousama/locations");
  // an unlocked location with no pictures yet (ZZB made another one's)
  const id = await freshLocation(page);
  // one picture made by hand in the Reference Studio
  await page.goto(`/projects/ojousama/studio?subject=location:${id}`);
  await priced(page);
  // the pictures just made in ZZB may hit the project's pace limit: the Studio says so, and a later click goes through
  await expect(async () => {
    if ((await page.getByTestId("studio-take").count()) === 0) {
      await page.getByTestId("studio-generate").click();
      await expect(page.getByTestId("studio-take")).toBeVisible({ timeout: 5_000 });
    }
  }).toPass({ timeout: 60_000, intervals: [3_000] });
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
  await expect(page.getByTestId("studio-take")).toHaveAttribute("data-status", "succeeded", {
    timeout: 60_000,
  });

  // on the location, it is offered as the main view; the main view is not ticked to be made again
  await page.goto(`/projects/ojousama/locations?open=${id}`);
  const set = page.locator(`#location-${id}`).getByTestId("location-set");
  const made = set.getByTestId("location-set-made");
  await expect(made.getByTestId("location-set-made-picture")).toHaveCount(1);
  await expect(set.locator('[data-view="main"] [data-testid="location-set-tick"]')).not.toBeChecked();
  await made.locator('[data-testid="location-set-use"][data-view="main"]').click();
  await expect(set.locator('[data-testid="location-set-view"][data-view="main"]')).toHaveAttribute(
    "data-state",
    "done",
    { timeout: 30_000 },
  );
  await expect(set.getByTestId("location-set-made")).toHaveCount(0);
  // the others its scenes need are made from it, in one click (the optional ones are not ticked)
  const total = await set.getByTestId("location-set-view").count();
  const needed = await set
    .locator('[data-testid="location-set-view"][data-needed="true"]:not([data-view="main"])')
    .count();
  if (needed === 0) await set.getByTestId("location-set-all").click();
  const ticked = needed || total - 1;
  expect(ticked).toBeGreaterThanOrEqual(1);
  await set.getByTestId("location-set-engine").selectOption({ label: "Mock Image 1 (test pattern)" });
  await expect(set.getByTestId("location-set-make")).toHaveText(
    `Make ${ticked} picture${ticked === 1 ? "" : "s"} · free`,
  );
  page.once("dialog", (d) => void d.accept());
  await set.getByTestId("location-set-make").click();
  await expect(async () => {
    await page.reload();
    await expect(
      page.locator(`#location-${id}`).locator('[data-testid="location-set-view"][data-state="done"]'),
    ).toHaveCount(ticked + 1, { timeout: 1000 });
  }).toPass({ timeout: 120_000 });
});

test("ZZD: every location at once: the empty ones described by Prism, then the pictures each one's script needs, one price, one click", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.goto("/projects/ojousama/locations");
  const all = page.getByTestId("all-locations");
  await expect(all).toBeVisible();
  // 1. an empty location is described first (its pictures would otherwise come from its name alone)
  const fill = all.getByTestId("all-locations-fill");
  if (await fill.count()) {
    await fill.click();
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("all-locations-fill")).toHaveCount(0, { timeout: 1000 });
      await expect(page.getByTestId("all-locations-describing")).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 90_000 });
  }
  await expect(page.getByTestId("all-locations-describe")).toContainText("Every location has a description");
  // 2. the needed pictures of every location, one confirmation
  const make = page.getByTestId("all-locations-make");
  if (await make.count()) {
    await page.getByTestId("all-locations-engine").selectOption({ label: "Mock Image 1 (test pattern)" });
    await expect(make).toHaveText(/^Make \d+ pictures? for \d+ locations? · free$/);
    let asked = "";
    page.once("dialog", (d) => {
      asked = d.message();
      void d.accept();
    });
    await make.click();
    await expect.poll(() => asked).toContain("Each location's main view is made first");
    await expect(page.getByTestId("all-locations-message")).toContainText("Making the pictures of", {
      timeout: 30_000,
    });
  }
  // the box shows where everything stands, and each location's pictures as they are made
  await expect(page.getByTestId("all-locations-progress")).toContainText(/\d+ of \d+ pictures made/);
  // every unlocked location ends with all its needed pictures made (the waiting ones start from each one's own
  // panel); a locked one is left as it is
  await expect(async () => {
    await page.reload();
    await expect(
      page
        .locator('[data-testid="all-locations-row"]')
        .filter({ hasText: "to make (" })
        .filter({ hasNotText: "· locked" }),
    ).toHaveCount(0, {
      timeout: 1000,
    });
  }).toPass({ timeout: 180_000 });
  await expect(
    page.locator('[data-testid="all-locations-picture"][data-state="done"]').first(),
  ).toBeVisible();
  await expect(page.locator('[data-testid="all-locations-picture"][data-state="making"]')).toHaveCount(0);
  // a made picture opens large where it is: the original, not the small preview the tile shows
  await page
    .locator('[data-testid="all-locations-picture"][data-state="done"]')
    .first()
    .getByTestId("zoom-open")
    .click();
  await expect(page.getByTestId("zoom-dialog").getByTestId("zoom-image")).toHaveAttribute(
    "src",
    /^\/api\/assets\/[0-9a-f-]{36}$/,
  );
  await page.getByTestId("zoom-close").click();
  await expect(page.getByTestId("zoom-dialog")).toHaveCount(0);
});

test("ZZE: every character at once: the ones with no sheet described by Prism, then the views each part needs, with their progress", async ({
  page,
}) => {
  test.setTimeout(400_000);
  await page.goto("/projects/ojousama/characters");
  // a new supporting part with nothing written yet
  await page.locator('input[name="name"]').fill("Team Captain");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(async () => {
    await page.goto("/projects/ojousama/characters");
    await expect(page.getByTestId("all-characters-row").filter({ hasText: "Team Captain" })).toHaveCount(1, {
      timeout: 1000,
    });
  }).toPass({ timeout: 30_000 });
  const all = page.getByTestId("all-characters");
  await expect(all.getByTestId("all-characters-progress")).toContainText(/\d+ of \d+ pictures made/);
  // 1. described by Prism from the script, one price, one click
  const fill = all.getByTestId("all-characters-fill");
  await expect(fill).toHaveText(/^Describe \d+ with Prism · free$/);
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await fill.click();
  await expect.poll(() => asked).toContain("from the script");
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId("all-characters-fill")).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByTestId("all-characters-describing")).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 90_000 });
  await expect(page.getByTestId("all-characters-describe")).toContainText(
    "Every character has a description",
  );
  // 2. the views each part needs, one confirmation; each shows its progress and ends made, with no reload
  await page.getByTestId("all-characters-engine").selectOption({ label: "Mock Image 1 (test pattern)" });
  const make = page.getByTestId("all-characters-make");
  await expect(make).toHaveText(/^Make \d+ pictures? for \d+ characters? · free$/);
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await make.click();
  await expect.poll(() => asked).toContain("front view is made first");
  await expect(page.getByTestId("all-characters-message")).toContainText("Making the pictures of", {
    timeout: 30_000,
  });
  await expect(
    page.locator('[data-testid="all-characters-picture"][data-state="making"]').first(),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("all-characters-make")).toHaveCount(0);
  // the count goes up as pictures finish, with no reload, and the new character's front view is made
  const madeNow = async () =>
    Number(/^(\d+) of/.exec(await page.getByTestId("all-characters-progress").innerText())?.[1] ?? "0");
  const before = await madeNow();
  await expect.poll(madeNow, { timeout: 90_000 }).toBeGreaterThan(before);
  const captainFront = page
    .getByTestId("all-characters-row")
    .filter({ hasText: "Team Captain" })
    .locator('[data-testid="all-characters-picture"][data-view="front"]');
  await expect(captainFront).toHaveAttribute("data-state", "done", { timeout: 240_000 });
  // a made picture opens large where it is, with who and which view under it; Escape closes it
  await captainFront.getByTestId("zoom-open").click();
  const large = page.getByTestId("zoom-dialog");
  await expect(large.getByTestId("zoom-image")).toHaveAttribute("src", /^\/api\/assets\/[0-9a-f-]{36}$/);
  await expect(large).toContainText("Team Captain");
  await page.keyboard.press("Escape");
  await expect(large).toHaveCount(0);
});

test("ZZF: the supporting cast is settled for the whole series: Prism says who each generic cue is, the creator names them, and the names go into the scripts", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // an episode of its own, whose script names two people only by what they are
  await page.goto("/projects/ojousama/episodes");
  await page.locator('input[name="title"]').fill("Cast test");
  await page.getByRole("button", { name: "Create episode" }).click();
  await expect(page).toHaveURL(/\/episodes\/ep-\d+\/script/, { timeout: 30_000 });
  const scriptUrl = page.url();
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. CAFE - DAY",
        "",
        "YUMEKO",
        "One coffee, please.",
        "",
        "BARISTA",
        "Coming right up.",
        "",
        "DRIVER (O.S.)",
        "The car is outside.",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  await page.goto("/projects/ojousama/characters");
  const panel = page.getByTestId("supporting-cast");
  await expect(panel).toContainText("Barista (1 line in 1 episode)");
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await panel.getByTestId("supporting-cast-plan").click();
  await expect.poll(() => asked).toContain("Nothing changes until you review and apply it");
  const review = page.getByTestId("supporting-cast-review");
  await expect(review).toBeVisible({ timeout: 90_000 });
  // Prism's barista, named by the creator; the driver left an extra for now; names written from her page below
  await review
    .locator('[data-testid="supporting-cast-person"][data-key="TEST BARISTA"]')
    .getByTestId("supporting-cast-name")
    .fill("Kaori Tanaka");
  const driver = review.locator('[data-testid="supporting-cast-group"][data-group*=":DRIVER:"]');
  await driver.locator("select").selectOption("extra");
  await review.getByTestId("supporting-cast-write-names").uncheck();
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await review.getByTestId("supporting-cast-apply").click();
  await expect.poll(() => asked).toContain("Kaori Tanaka)");
  await expect(page.getByTestId("supporting-cast-done")).toContainText("Kaori Tanaka", { timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("supporting-cast-settled")).toContainText("Barista → Kaori Tanaka");
  await expect(page.getByTestId("supporting-cast-review")).toHaveCount(0);

  // her page: her lines are still cued BARISTA in the script; her name is written in, and the script says it
  await page
    .locator('a[href^="/projects/ojousama/characters/"]')
    .filter({ hasText: "Kaori Tanaka" })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: "Kaori Tanaka" })).toBeVisible();
  const names = page.getByTestId("name-in-scripts");
  await expect(names).toContainText(/cued BARISTA \(episode \d+\)/);
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await names.getByTestId("name-in-scripts-write").click();
  await expect.poll(() => asked).toContain("Write KAORI TANAKA into the scripts in place of BARISTA");
  await expect(names).toContainText("KAORI TANAKA is in the scripts now: 1 cue in 1 episode", {
    timeout: 30_000,
  });
  await page.goto(scriptUrl);
  let script = await page.locator('textarea[name="scriptText"]').inputValue();
  expect(script).toMatch(/^KAORI TANAKA$/m);
  expect(script).not.toMatch(/^BARISTA$/m);
  expect(script).toContain("Coming right up.");

  // asked again, the driver becomes a person, and his name goes into the script as the cast is applied
  await page.goto("/projects/ojousama/characters");
  await expect(page.getByTestId("supporting-cast")).not.toContainText("Barista (");
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("supporting-cast-plan").click();
  const again = page.getByTestId("supporting-cast-review");
  await expect(again).toBeVisible({ timeout: 90_000 });
  await expect(again.getByTestId("supporting-cast-write-names")).toBeChecked();
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await again.getByTestId("supporting-cast-apply").click();
  await expect.poll(() => asked).toContain("Their names are written into the scripts");
  await expect(page.getByTestId("supporting-cast-done")).toContainText("Their names are in the scripts now", {
    timeout: 30_000,
  });
  await page.goto(scriptUrl);
  script = await page.locator('textarea[name="scriptText"]').inputValue();
  // the cue's parentheses stay; the line is the driver's
  expect(script).toMatch(/^TEST DRIVER \(O\.S\.\)$/m);
  expect(script).toContain("The car is outside.");
});

test("ZZG: looks are planned from the scripts by Prism, edited and created, then a picture of each is made with its progress", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // a character of her own, with a photo (a look's picture is drawn from the character's own pictures)
  await page.goto("/projects/ojousama/characters");
  await page.locator('input[name="name"]').fill("Hana Sato");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { name: "Hana Sato" })).toBeVisible({ timeout: 30_000 });
  const upload = page.getByTestId("character-photo-upload");
  await upload.getByTestId("studio-upload-file").setInputFiles({
    name: "hana.jpg",
    mimeType: "image/jpeg",
    buffer: await drawnJpeg(page, 1200, 1600, 0),
  });
  await expect(upload.getByTestId("studio-upload-item")).toHaveCount(1, { timeout: 30_000 });
  await upload.getByTestId("studio-upload-submit").click();
  await expect(upload.getByTestId("studio-upload-status")).toContainText("1 photo added to Hana Sato", {
    timeout: 30_000,
  });
  // an episode that puts her on a court
  await page.goto("/projects/ojousama/episodes");
  await page.locator('input[name="title"]').fill("Looks test");
  await page.getByRole("button", { name: "Create episode" }).click();
  await expect(page).toHaveURL(/\/episodes\/ep-\d+\/script/, { timeout: 30_000 });
  await page
    .locator('textarea[name="scriptText"]')
    .fill(["INT. RIVERSIDE GYM - COURT - DAY", "", "HANA SATO", "Pass it here!", ""].join("\n"));
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  // 1. Prism plans what she wears from where the script puts her; nothing is created until it is reviewed
  await page.goto("/projects/ojousama/looks");
  const all = page.getByTestId("all-looks");
  await expect(all.getByTestId("all-looks-plan")).toContainText("Hana Sato (Riverside Gym - Court)");
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await all.getByTestId("all-looks-plan-go").click();
  await expect.poll(() => asked).toContain("Nothing is created until you review it");
  const review = page.getByTestId("all-looks-review");
  await expect(review).toBeVisible({ timeout: 90_000 });
  // only her first look, renamed; everything else unticked
  const hers = review.locator('[data-testid="all-looks-review-character"]').filter({ hasText: "Hana Sato" });
  await expect(hers.getByTestId("all-looks-review-look")).toHaveCount(2);
  const boxes = review.getByTestId("all-looks-review-use");
  for (let i = 0; i < (await boxes.count()); i++) await boxes.nth(i).uncheck();
  await hers.getByTestId("all-looks-review-use").first().check();
  await hers.getByTestId("all-looks-review-name").first().fill("Game uniform");
  await expect(review.getByTestId("all-looks-apply")).toHaveText("Create 1 look");
  await review.getByTestId("all-looks-apply").click();
  await expect(page.getByTestId("all-looks-applied")).toContainText("Created 1 look for 1 character", {
    timeout: 30_000,
  });

  // 2. her look has no picture: one click makes it, shown with its progress, and it becomes the look's picture
  const row = page.locator('[data-testid="all-looks-row"]').filter({ hasText: "Hana Sato" });
  await expect(row).toContainText("1 to make", { timeout: 30_000 });
  await page.getByTestId("all-looks-engine").selectOption({ label: "Mock Image 1 (test pattern)" });
  const make = page.getByTestId("all-looks-make");
  await expect(make).toHaveText(/^Make \d+ pictures? for \d+ characters? · free$/);
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await make.click();
  await expect.poll(() => asked).toContain("drawn from their own reference pictures");
  await expect(row.getByTestId("all-looks-picture")).toHaveAttribute("data-state", "done", {
    timeout: 180_000,
  });
  // the outfit's picture opens large where it is
  await row.getByTestId("all-looks-picture").getByTestId("zoom-open").click();
  await expect(page.getByTestId("zoom-dialog").getByTestId("zoom-image")).toHaveAttribute(
    "src",
    /^\/api\/assets\/[0-9a-f-]{36}$/,
  );
  await expect(page.getByTestId("zoom-dialog")).toContainText("Hana Sato");
  await page.getByTestId("zoom-close").click();
  await expect(page.getByTestId("zoom-dialog")).toHaveCount(0);
  // it is the look's own picture now (after a reload too), and the Bible says what she wears where
  await page.reload();
  const editor = page.locator('[data-testid="looks-character"]').filter({ hasText: "Hana Sato" });
  await expect(editor.getByTestId("look-ref-thumb")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.locator('[data-testid="all-looks-row"]').filter({ hasText: "Hana Sato" })).toContainText(
    "✓ all made",
  );
  await page.goto("/projects/ojousama/bible");
  expect(await page.locator('textarea[name="continuityRules"]').inputValue()).toContain(
    "Hana Sato wears: Game uniform (test games).",
  );
});

test("ZZH: a role with a sheet is still sorted out: its lines split by whose scenes they are in, and the role becomes the person it mostly was", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // "Teammate" was described before the cast was settled (it has a sheet), and the script uses it on both leads' sides
  await page.goto("/projects/ojousama/characters");
  await page.locator('input[name="name"]').fill("Teammate");
  await page.locator('textarea[name="description"]').fill("A tall girl with a ponytail.");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { name: "Teammate" })).toBeVisible({ timeout: 30_000 });
  await page.goto("/projects/ojousama/episodes");
  await page.locator('input[name="title"]').fill("Sides test");
  await page.getByRole("button", { name: "Create episode" }).click();
  await expect(page).toHaveURL(/\/episodes\/ep-\d+\/script/, { timeout: 30_000 });
  const scriptUrl = page.url();
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. HOME GYM - DAY",
        "",
        "YUMEKO",
        "Ready?",
        "",
        "TEAMMATE",
        "Always.",
        "",
        "TEAMMATE",
        "Let's run it again.",
        "",
        "INT. AWAY GYM - NIGHT",
        "",
        "SEAN",
        "Nice shot.",
        "",
        "TEAMMATE (O.S.)",
        "Thanks, captain.",
        "",
        "INT. CITY ARENA - DAY",
        "",
        "SEAN",
        "We are up.",
        "",
        "YUMEKO",
        "So are we.",
        "",
        "TEAMMATE",
        "Good luck, both of you.",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  // still open, sheet or not, and flagged as probably more than one person
  await page.goto("/projects/ojousama/characters");
  const panel = page.getByTestId("supporting-cast");
  await expect(panel).toContainText("Teammate (4 lines in 1 episode)");
  await expect(panel.getByTestId("supporting-cast-split")).toContainText("probably more than one person");
  page.once("dialog", (d) => void d.accept());
  await panel.getByTestId("supporting-cast-plan").click();
  const review = page.getByTestId("supporting-cast-review");
  await expect(review).toBeVisible({ timeout: 90_000 });
  // one person per side; the one the role mostly was keeps its sheet
  const hers = review.locator('[data-testid="supporting-cast-person"][data-key="TEST TEAMMATE OF YUMEKO"]');
  const his = review.locator('[data-testid="supporting-cast-person"][data-key="TEST TEAMMATE OF SEAN"]');
  await expect(hers).toContainText("with Yumeko");
  await expect(his).toContainText("with Sean");
  await expect(hers.getByTestId("supporting-cast-takes")).toContainText("Teammate becomes this person");
  await expect(hers.getByTestId("supporting-cast-takes").locator("input")).toBeChecked();
  await expect(his.getByTestId("supporting-cast-takes")).toHaveCount(0);
  await expect(his).toContainText("a new supporting character");
  // a line left with the role follows it: the choice says who that will be
  await expect(
    review.locator(
      '[data-testid="supporting-cast-group"][data-group*=":TEAMMATE:YUMEKO"] option[value="keep"]',
    ),
  ).toHaveText(/Teammate, who becomes Test Teammate of Yumeko/);
  await expect(review.getByTestId("supporting-cast-leaving")).toHaveCount(0);
  // the one who speaks to both leads is left an extra; everything else is left as it is
  await review
    .locator('[data-testid="supporting-cast-group"][data-group$=":TEAMMATE:SEAN+YUMEKO"] select')
    .selectOption("extra");
  const rows = review.locator('[data-testid="supporting-cast-group"]');
  for (let i = 0; i < (await rows.count()); i++)
    if (!((await rows.nth(i).getAttribute("data-group")) ?? "").includes(":TEAMMATE:"))
      await rows.nth(i).locator("select").selectOption("keep");
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await review.getByTestId("supporting-cast-apply").click();
  await expect.poll(() => asked).toContain("1 new character (Test Teammate of Sean)");
  expect(asked).toContain("Teammate becomes Test Teammate of Yumeko");
  const done = page.getByTestId("supporting-cast-done");
  await expect(done).toContainText("Added Test Teammate of Sean.", { timeout: 30_000 });
  await expect(done).toContainText("Teammate is now Test Teammate of Yumeko (sheet and pictures kept).");
  await expect(done).toContainText("Their names are in the scripts now (3 cues in 1 episode");

  // the script names each line's own person; nothing else changed
  await page.goto(scriptUrl);
  const script = await page.locator('textarea[name="scriptText"]').inputValue();
  expect(script.match(/^TEST TEAMMATE OF YUMEKO$/gm)).toHaveLength(2);
  expect(script).toMatch(/^TEST TEAMMATE OF SEAN \(O\.S\.\)$/m);
  expect(script.match(/^TEAMMATE$/gm)).toHaveLength(1);
  expect(script).toContain("Thanks, captain.");
  // the role is the person now, with its sheet. The extra is still no one: its cue did not go to the people who
  // share it in this episode when the script was written
  await page.goto("/projects/ojousama/characters");
  await expect(page.getByTestId("supporting-cast")).toContainText("Teammate (1 line in 1 episode)");
  await expect(page.getByTestId("supporting-cast")).not.toContainText("Teammate →");
  await page
    .locator('a[href^="/projects/ojousama/characters/"]')
    .filter({ hasText: "Test Teammate of Yumeko" })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: "Test Teammate of Yumeko" })).toBeVisible();
  expect(await page.locator('textarea[name="description"]').first().inputValue()).toContain(
    "A tall girl with a ponytail.",
  );
});

test("ZZI: a role with a sheet whose lines all go elsewhere stays unless the creator sends it to the Trash, where it can be restored", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // two roles described before the cast was settled: a coach, and the fans (a crowd)
  for (const [name, description] of [
    ["Coach", "A stern man in a tracksuit."],
    ["Fans", "A noisy row of students."],
  ] as const) {
    await page.goto("/projects/ojousama/characters");
    await page.locator('input[name="name"]').fill(name);
    await page.locator('textarea[name="description"]').fill(description);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible({ timeout: 30_000 });
  }
  await page.goto("/projects/ojousama/episodes");
  await page.locator('input[name="title"]').fill("Leaving test");
  await page.getByRole("button", { name: "Create episode" }).click();
  await expect(page).toHaveURL(/\/episodes\/ep-\d+\/script/, { timeout: 30_000 });
  const scriptUrl = page.url();
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. SCHOOL GYM - DAY",
        "",
        "YUMEKO",
        "Again.",
        "",
        "COACH",
        "Too slow.",
        "",
        "FANS",
        "Go, Yumeko!",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  await page.goto("/projects/ojousama/characters");
  const panel = page.getByTestId("supporting-cast");
  await expect(panel).toContainText("Coach (1 line in 1 episode)");
  await expect(panel).toContainText("Fans (1 line in 1 episode)");
  page.once("dialog", (d) => void d.accept());
  await panel.getByTestId("supporting-cast-plan").click();
  const review = page.getByTestId("supporting-cast-review");
  await expect(review).toBeVisible({ timeout: 90_000 });

  // Prism calls the fans extras: the role has a sheet, so it is not thrown away for that. It stays unless chosen
  const fans = review.locator('[data-testid="supporting-cast-leaving"][data-role="Fans"]');
  await expect(fans).toContainText("Every line of Fans is given to someone else or made an extra.");
  await expect(fans).toContainText("restored for 30 days, then it is deleted for good");
  await expect(fans.locator('input[type="checkbox"]')).not.toBeChecked();
  // the coach would become Prism's person; made a new character instead, the role is left with nothing
  const coach = review.locator('[data-testid="supporting-cast-leaving"][data-role="Coach"]');
  await expect(coach).toHaveCount(0);
  const person = review.locator('[data-testid="supporting-cast-person"][data-key="TEST COACH"]');
  await person.getByTestId("supporting-cast-takes").locator("input").uncheck();
  await expect(coach).toContainText("Coach will have no lines left.");
  await expect(coach.locator('input[type="checkbox"]')).not.toBeChecked();
  await coach.locator('input[type="checkbox"]').check();
  // everything else is left as it is
  const rows = review.locator('[data-testid="supporting-cast-group"]');
  for (let i = 0; i < (await rows.count()); i++)
    if (!/:(COACH|FANS):/.test((await rows.nth(i).getAttribute("data-group")) ?? ""))
      await rows.nth(i).locator("select").selectOption("keep");
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await review.getByTestId("supporting-cast-apply").click();
  await expect.poll(() => asked).toContain("1 new character (Test Coach)");
  expect(asked).toContain("Coach goes to the Trash (kept there for 30 days)");
  expect(asked).not.toContain("Fans");
  const done = page.getByTestId("supporting-cast-done");
  await expect(done).toContainText("Added Test Coach.", { timeout: 30_000 });
  await expect(done).toContainText("Coach had no lines left and went to the Trash (kept there for 30 days).");
  await expect(done).toContainText(
    "1 line chosen as an extra stays with Fans (kept, not moved to the Trash).",
  );

  // the coach's cue is his name now; the fans' cue and line are as they were
  await page.goto(scriptUrl);
  const script = await page.locator('textarea[name="scriptText"]').inputValue();
  expect(script).toMatch(/^TEST COACH$/m);
  expect(script).toMatch(/^FANS$/m);
  await page.goto("/projects/ojousama/characters");
  await expect(page.getByTestId("supporting-cast")).toContainText("Fans (1 line in 1 episode)");
  await expect(page.getByTestId("supporting-cast")).not.toContainText("Coach (1 line");
  const sheet = page
    .locator('a[href^="/projects/ojousama/characters/"]')
    .filter({ hasText: "A stern man in a tracksuit." });
  await expect(sheet).toHaveCount(0);

  // the role is in the Trash with its days left, and comes back from there with its sheet
  await page.goto("/projects/ojousama/trash");
  const trashed = page.locator('[data-testid="trash-subject"][data-name="Coach"]');
  await expect(trashed).toContainText("days left");
  await trashed.getByTestId("trash-subject-restore").click();
  await expect(trashed).toHaveCount(0, { timeout: 30_000 });
  await page.goto("/projects/ojousama/characters");
  await expect(sheet).toHaveCount(1);
});

test("ZZJ: once everyone who speaks is a named person the cast step says so, and the result of the plan stays on screen", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // a series of its own, with one person its script names only by what they are
  await page.goto("/");
  await page.getByTestId("new-series-title").fill("Counter Service");
  await page.locator("#premise").fill("A night-shift barista hears every secret in the city.");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/counter-service\/start/, { timeout: 30_000 });
  await page.goto("/projects/counter-service/episodes/ep-1/script");
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      ["INT. CAFE - NIGHT", "", "BARISTA", "Last orders.", "", "BARISTA (O.S.)", "We close in ten.", ""].join(
        "\n",
      ),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  await page.goto("/projects/counter-service/characters");
  const panel = page.getByTestId("supporting-cast");
  await expect(panel).toContainText("Barista (2 lines in 1 episode)");
  page.once("dialog", (d) => void d.accept());
  await panel.getByTestId("supporting-cast-plan").click();
  const review = page.getByTestId("supporting-cast-review");
  await expect(review).toBeVisible({ timeout: 90_000 });
  page.once("dialog", (d) => void d.accept());
  await review.getByTestId("supporting-cast-apply").click();
  const done = page.getByTestId("supporting-cast-done");
  await expect(done).toContainText("Their names are in the scripts now (2 cues in 1 episode", {
    timeout: 30_000,
  });
  // nothing is left to settle: the step stays, says so, and still shows what was just done
  await expect(panel).toContainText("Everyone who speaks is a named person.");
  await expect(review).toHaveCount(0);
  await page.waitForTimeout(3000);
  await expect(done).toContainText("Added Test Barista.");
  await page.reload();
  await expect(page.getByTestId("supporting-cast")).toContainText("Everyone who speaks is a named person.");
  await expect(page.getByTestId("supporting-cast-plan")).toHaveCount(0);
});

test("ZZK: an episode's shots are planned by Prism for every scene at once, looked over, and created with their place, people and outfits", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // a series of its own: two scenes, two people, one of them in both
  await page.goto("/");
  await page.getByTestId("new-series-title").fill("Shot Day");
  await page.locator("#premise").fill("A point guard learns what to do with a day off.");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/start/, { timeout: 30_000 });
  const base = "/projects/shot-day";
  await page.goto(`${base}/episodes/ep-1/script`);
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. TEST GAMES HALL - DAY",
        "",
        "Kaede ties her shoes at the baseline.",
        "",
        "KAEDE MORI",
        "Ready when you are.",
        "",
        "REN OKADA",
        "Then let's go.",
        "",
        "EXT. STREET - DAYS OFF - DAY",
        "",
        "KAEDE MORI",
        "No practice today.",
        "",
        "KAEDE MORI",
        "I don't know what to do with my hands.",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });

  // before the places are set the step says so, scene by scene
  await page.goto(`${base}/episodes/ep-1/shots`);
  const panel = page.getByTestId("all-shots");
  await expect(panel.getByTestId("all-shots-unplaced-note")).toContainText("2 scenes have no location yet");
  await expect(panel.getByTestId("all-shots-unplaced")).toHaveCount(2);

  // steps 1 to 3 of getting the episode ready: its places and people, then what they wear (the test writer's looks)
  await page.goto(`${base}/prepare?ep=ep-1`);
  for (const [key, name] of [
    ["KAEDE MORI", "Kaede Mori"],
    ["REN OKADA", "Ren Okada"],
  ] as const) {
    const person = page.locator(`[data-testid="prep-person"][data-key="${key}"]`);
    await person.getByTestId("prep-person-choice").selectOption("new");
    await person.getByTestId("prep-person-name").fill(name);
  }
  await page.getByTestId("prep-apply").click();
  await expect(page.getByTestId("prep-done")).toHaveText(/2 scenes placed and 4 lines linked/, {
    timeout: 30_000,
  });
  await expect(page.getByTestId("prep-step").nth(3)).toContainText("0/2 scenes have shots");
  await page.goto(`${base}/looks`);
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("all-looks-plan-go").click();
  const looks = page.getByTestId("all-looks-review");
  await expect(looks).toBeVisible({ timeout: 90_000 });
  await looks.getByTestId("all-looks-apply").click();
  await expect(page.getByTestId("all-looks-applied")).toContainText("Created 4 looks for 2 characters", {
    timeout: 30_000,
  });

  // 1. the Shots step, reached from the episode's steps: every scene is ticked, one price, one question
  await page.goto(`${base}/prepare?ep=ep-1`);
  await page.getByTestId("prep-all-shots").click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots#all-shots$/);
  await expect(panel.getByTestId("all-shots-summary")).toContainText("0 of 2 scenes have shots.");
  await expect(panel.getByTestId("all-shots-unplaced-note")).toHaveCount(0);
  const scene = (n: number) => panel.locator(`[data-testid="all-shots-scene"][data-scene="${n}"]`);
  await expect(scene(1)).toHaveAttribute("data-status", "none");
  await expect(scene(1)).toContainText("INT. TEST GAMES HALL - DAY · 2 lines");
  await expect(scene(2).getByTestId("all-shots-status")).toHaveText("Not planned yet");
  const plan = panel.getByTestId("all-shots-plan");
  await expect(plan).toHaveText("Plan the shots of 2 scenes with Prism · free");
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  await plan.click();
  await expect.poll(() => asked).toContain("Nothing is created until you have looked the plans over.");
  // the page keeps itself up to date until both plans are written; nothing is created yet
  await expect(scene(1)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await expect(scene(2)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await expect(panel.getByTestId("all-shots-summary")).toContainText("0 of 2 scenes have shots.");
  await expect(panel.getByTestId("all-shots-planning")).toHaveCount(0);
  await expect(panel.getByTestId("all-shots-done")).toHaveCount(0);
  await expect(scene(1).getByTestId("all-shots-status")).toContainText(/\d+ shots planned/);

  // 2. what each plan would create is listed in its row, and each plan has its own page for changes
  const list = scene(1).getByTestId("all-shots-list");
  await list.locator("summary").click();
  await expect(list.locator("li").first()).toContainText("wide · Kaede Mori, Ren Okada · 2 lines");
  // what everyone wears is the Look that fits where the scene is
  const review = await scene(1).getByTestId("all-shots-review").getAttribute("href");
  expect(review).toMatch(/^\/projects\/shot-day\/episodes\/ep-1\/scenes\/[^/]+\/plan\?proposal=/);
  expect((await page.request.get(review!)).status()).toBe(200);
  const worn = (n: number, who: string) =>
    scene(n).getByTestId("all-shots-wear").getByLabel(`What ${who} wears in scene ${n}`);
  await expect(worn(1, "Kaede Mori").locator("option:checked")).toHaveText("Test uniform");
  await expect(worn(1, "Ren Okada").locator("option:checked")).toHaveText("Test uniform");
  await expect(worn(2, "Kaede Mori").locator("option:checked")).toHaveText("Test casual");
  await expect(scene(2).getByTestId("all-shots-wear")).not.toContainText("Ren Okada");
  // the creator decides otherwise for the street
  await worn(2, "Kaede Mori").selectOption({ label: "Test uniform" });

  // 3. created together. The browser's own question is blocked here, so it is asked in the page
  const create = panel.getByTestId("all-shots-create");
  await expect(create).toHaveText(/^Create the \d+ shots of 2 scenes$/);
  await create.click();
  const ask = panel.getByTestId("all-shots-confirm");
  await expect(ask).toContainText(
    "Each one gets its scene's location, the people in frame and their outfits.",
  );
  await ask.getByTestId("all-shots-yes").click();
  const done = panel.getByTestId("all-shots-done");
  await expect(done).toHaveText(/^Created \d+ shots in 2 scenes\.$/, { timeout: 60_000 });
  const count = Number((await done.innerText()).match(/Created (\d+)/)![1]);
  await expect(panel.getByTestId("all-shots-summary")).toContainText(
    `✓ 2 of 2 scenes have shots (${count} shots).`,
    { timeout: 30_000 },
  );
  await expect(scene(1)).toHaveAttribute("data-status", "made");
  await expect(scene(2).getByTestId("all-shots-status")).toHaveText(/^✓ \d+ shots? · plan again$/);
  const again = await scene(2).getByTestId("all-shots-again").getAttribute("href");
  expect(again).toMatch(/^\/projects\/shot-day\/episodes\/ep-1\/scenes\/[^/]+\/plan$/);
  expect((await page.request.get(again!)).status()).toBe(200);
  await expect(plan).toHaveCount(0);
  await expect(create).toHaveCount(0);
  await expect(done).toBeVisible(); // what was done stays on screen

  // the Shots are in the episode's list, each in its scene's place with the people in frame
  await page.reload();
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(count);
  await expect(rows.filter({ hasText: "Test Games Hall" }).first()).toBeVisible();
  await expect(rows.filter({ hasText: "Kaede Mori, Ren Okada" }).first()).toBeVisible();
  await expect(rows.filter({ hasText: "No practice today." }).first()).toContainText("Street");
  // and dressed: in the street, as the creator chose
  await rows.filter({ hasText: "No practice today." }).first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots\/[^/]+/, { timeout: 30_000 });
  const cast = page.locator('div[class*="p-2.5"]', {
    has: page.locator('input[name="characterId"]:checked'),
  });
  await expect(cast).toHaveCount(1);
  await expect(cast).toContainText("Kaede Mori");
  await expect(cast.locator('select[name^="look:"] option:checked')).toHaveText("Test uniform");

  // the episode's steps say so too
  await page.goto(`${base}/prepare?ep=ep-1`);
  await expect(page.getByTestId("prep-step").nth(3)).toContainText(`2/2 scenes have shots · ${count} shots`);
});

test("ZZL: every shot of an episode gets its picture: the details a picture needs are filled in for free, then one picture per shot is made and put to use", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // continues ZZK's series (its two scenes have their shots): run them together, e.g. -g "ZZK|ZZL"
  const base = "/projects/shot-day";
  await page.goto(`${base}/prepare?ep=ep-1`);
  const chip = page.getByTestId("prep-step").nth(4);
  await expect(chip, "ZZL continues the series ZZK creates").toContainText("Pictures of the shots");
  const total = Number((await chip.innerText()).match(/0\/(\d+) shots have a picture/)![1]);
  expect(total).toBeGreaterThan(3);
  // the steps that are done are folded away; the next one to do is said at the top
  await expect(page.locator("#prep-1")).not.toHaveAttribute("open", "");
  await expect(page.locator("#prep-4")).not.toHaveAttribute("open", "");
  await expect(page.locator("#prep-5")).toHaveAttribute("open", "");
  await expect(page.getByTestId("prep-next")).toContainText("Next: step 2, their pictures.");
  // a folded step is still there
  await page.locator("#prep-4").getByTestId("fold-toggle").click();
  await expect(page.getByTestId("prep-all-shots")).toBeVisible();
  await page.getByTestId("prep-all-frames").click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots#all-frames$/);

  // the Shots step is done, so it is folded and the pictures are the step in front
  const fold = page.getByTestId("all-shots-fold");
  await expect(fold).not.toHaveAttribute("open", "");
  await expect(fold).toContainText(`${total} shots in 2 scenes`);
  const panel = page.getByTestId("all-frames");
  await expect(panel.getByTestId("all-frames-progress")).toContainText(`0 of ${total} shots have a picture`);
  const tiles = panel.getByTestId("all-frames-shot");
  const inState = (state: string) => panel.locator(`[data-testid="all-frames-shot"][data-state="${state}"]`);
  await expect(tiles).toHaveCount(total);
  await expect(inState("details")).toHaveCount(total);
  // a shot without a picture has nothing to enlarge: its box and its name open the shot, whose corner says so
  await expect(tiles.first().getByTestId("zoom-open")).toHaveCount(0);
  await tiles.first().getByTestId("all-frames-shot-link").click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots\/[^/]+$/, { timeout: 30_000 });
  await expect(page.getByTestId("rail-picture")).toHaveAttribute("data-kind", "none");
  await expect(page.getByTestId("rail-picture").getByTestId("zoom-open")).toHaveCount(0);
  await expect(page.getByTestId("rail-picture-note")).toContainText("This shot has no picture yet.");
  await expect(page.getByTestId("rail-picture-change")).toHaveText("Make it");
  await page.goto(`${base}/episodes/ep-1/shots#all-frames`);
  await expect(inState("details")).toHaveCount(total);
  const make = panel.getByTestId("all-frames-make");
  await expect(make).toBeDisabled();
  await expect(panel.getByTestId("all-frames-why-none")).toHaveText("Fill in the details above first.");

  // 1. what each shot still needs, free. The browser's own question is blocked here, so it is asked in the page
  const fill = panel.getByTestId("all-frames-fill");
  await expect(fill).toHaveText(`Fill in the details of ${total} shots · free`);
  await expect(panel.getByTestId("all-frames-locks")).toContainText(
    /It also locks the \d+ looks? and 2 locations/,
  );
  await expect(panel.getByTestId("all-frames-weather")).toHaveValue("Clear");
  await panel.getByTestId("all-frames-weather").fill("Overcast");
  await fill.click();
  const ask = panel.getByTestId("all-frames-confirm");
  await expect(ask).toContainText("Free. Only empty fields are filled; nothing you wrote changes.");
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-details-done")).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByTestId("all-frames-filled")).toHaveText(
    new RegExp(`^Filled in the details of ${total} shots and locked \\d+ looks? and 2 locations\\.$`),
  );
  await expect(inState("details")).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-blocked")).toHaveCount(0);

  // a shot with lines is drawn like any other: a voice chosen for a line later does not mark its picture out of date,
  // so nothing is left for after the voices and nothing asks about them. Scenes can be left out
  await expect(inState("ready")).toHaveCount(total);
  await expect(panel.getByTestId("all-frames-lines")).toHaveCount(0);
  await expect(panel).not.toContainText("with lines");
  // the engine Prism suggests is a paid one: its price for exactly these pictures is on the button before anything
  // runs. The pictures here are made with the free test engine.
  const engine = panel.getByTestId("all-frames-engine");
  await expect(engine.locator("option:checked")).toContainText("(suggested)");
  await expect(make).toHaveText(new RegExp(`^Make ${total} pictures · \\$\\d+\\.\\d{2}$`));
  await engine.selectOption("mock/mock-image-1");
  await expect(make).toHaveText(`Make ${total} pictures · free`);
  const street = panel.locator('[data-testid="all-frames-scene"][data-scene="2"]');
  const inStreet = await street.getByTestId("all-frames-shot").count();
  await street.getByTestId("all-frames-pick").uncheck();
  await expect(make).toHaveText(
    `Make ${total - inStreet} picture${total - inStreet === 1 ? "" : "s"} · free`,
  );
  await street.getByTestId("all-frames-pick").check();
  await expect(make).toHaveText(`Make ${total} pictures · free`);
  // every scene can be unticked at once, to try a single scene first
  await panel.getByTestId("all-frames-tick-none").click();
  await expect(make).toHaveText("Nothing to make right now");
  await expect(make).toBeDisabled();
  await expect(panel.getByTestId("all-frames-why-none")).toHaveText(
    "Tick a scene below to make its pictures.",
  );
  await street.getByTestId("all-frames-pick").check();
  await expect(make).toHaveText(`Make ${inStreet} picture${inStreet === 1 ? "" : "s"} · free`);
  await panel.getByTestId("all-frames-tick-all").click();
  await expect(make).toHaveText(`Make ${total} pictures · free`);
  // the test engine draws a test pattern from nothing: no word about what an engine leaves out
  await expect(panel.getByTestId("all-frames-no-place")).toHaveCount(0);

  // 2. one picture per shot, for one confirmation: three at a time, the rest wait their turn on the server
  await make.click();
  await expect(ask).toContainText(`Make a picture of ${total} shots with Mock Image 1 for free?`);
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-message")).toHaveText(
    `Making 3 pictures. ${total - 3} more wait${total - 3 === 1 ? "s" : ""} on the server for a free slot (the page can be closed).`,
    { timeout: 30_000 },
  );
  await expect(panel.getByTestId("all-frames-keep-open")).toBeVisible();
  // (the worker may already have started the next ones)
  await expect(panel.getByTestId("all-frames-stop")).toHaveText(/^Stop the \d+ still waiting$/);
  await expect(panel.getByTestId("all-frames-making").first()).toBeVisible();
  // each finished picture becomes its shot's picture, and the ones waiting start as slots free up
  await expect(inState("done")).toHaveCount(total, { timeout: 200_000 });
  await expect(panel.getByTestId("all-frames-progress")).toContainText(
    `✓ ${total} of ${total} shots have a picture`,
  );
  await expect(panel.locator('[data-testid="all-frames-shot"] img')).toHaveCount(total);
  await expect(panel.getByTestId("all-frames-stop")).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-message")).toHaveCount(0);
  await expect(make).toHaveText("Nothing to make right now");

  // before filming, the pictures can be checked (docs/picture-checks.md): the price is shown and confirmed first; the
  // free test checker here finds nothing, so every picture looks right and its tile in Redo pictures says so
  const checks = page.getByTestId("picture-checks");
  await expect(checks.getByTestId("checks-summary")).toHaveText(
    `0 look right · 0 need a look · ${total} not checked`,
  );
  await expect(checks.getByTestId("checks-go")).toHaveText(`Check ${total} pictures`);
  await expect(checks.getByTestId("checks-auto")).not.toBeChecked();
  await checks.getByTestId("checks-go").click();
  await expect(checks.getByTestId("checks-confirm")).toContainText(
    new RegExp(`^Check ${total} pictures for up to \\$\\d+\\.\\d{2}\\?`),
  );
  await checks.getByTestId("checks-yes").click();
  await expect(checks.getByTestId("checks-message")).toHaveText(
    `Checking ${total} pictures. Results appear here as they come in (the page can be closed).`,
  );
  await expect(checks.getByTestId("checks-summary")).toHaveText(
    `${total} look right · 0 need a look · 0 not checked`,
    {
      timeout: 30_000,
    },
  );
  await expect(page.getByTestId("redo-checked")).toHaveCount(total);
  await expect(page.getByTestId("redo-add-flagged")).toHaveCount(0);
  await checks.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/picture-checks.png" });

  // they are still there after a reload. A picture opens large where it is: the original, not the small preview the
  // tile shows, with the shot's name under it. Escape closes it, and the page is still the Shots page
  await page.reload();
  await expect(inState("done")).toHaveCount(total);
  const tile = street.getByTestId("all-frames-shot").first();
  const code = (await tile.getAttribute("data-shot"))!;
  await expect(tile.getByTestId("all-frames-picture")).toHaveAttribute(
    "src",
    /^\/api\/assets\/[0-9a-f-]{36}\/preview$/,
  );
  await tile.getByTestId("zoom-open").click();
  const zoom = page.getByTestId("zoom-dialog");
  await expect(zoom.getByTestId("zoom-image")).toHaveAttribute("src", /^\/api\/assets\/[0-9a-f-]{36}$/);
  await expect(zoom.getByTestId("zoom-image")).toHaveJSProperty("complete", true);
  expect(
    await zoom.getByTestId("zoom-image").evaluate((el) => (el as HTMLImageElement).naturalWidth),
  ).toBeGreaterThan(0);
  await expect(zoom).toContainText(code);
  // the large view covers the window, whatever holds the small picture
  const box = (await zoom.boundingBox())!;
  const view = page.viewportSize()!;
  expect(Math.round(box.width)).toBe(view.width);
  expect(Math.round(box.height)).toBe(view.height);
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots(#all-frames)?$/);
  // the name under a picture opens its shot, and so does "Open the shot" under the large picture
  await expect(tile.getByTestId("all-frames-shot-link")).toHaveAttribute(
    "href",
    /^\/projects\/shot-day\/episodes\/ep-1\/shots\/[^/?#]+$/,
  );
  await tile.getByTestId("zoom-open").click();
  await zoom.getByTestId("all-frames-open-shot").click();
  await expect(page).toHaveURL(/\/projects\/shot-day\/episodes\/ep-1\/shots\/[^/]+/, { timeout: 30_000 });
  await expect(zoom).toHaveCount(0);

  // the shot's own page shows that picture in its corner at once, with no section to open first
  const corner = page.getByTestId("rail-picture");
  await expect(corner).toHaveAttribute("data-kind", "production_frame");
  const cornerPicture = corner.getByTestId("rail-picture-image");
  await expect(cornerPicture).toBeVisible();
  await expect(cornerPicture).toHaveJSProperty("complete", true);
  expect(await cornerPicture.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator("#production_frame")).not.toHaveAttribute("open", "");
  await expect(corner.getByTestId("rail-picture-note")).toContainText(
    "This shot’s picture. Click it to see it large.",
  );
  // it is in the corner on a wide window, and the first thing on the page on a narrow one
  const top = async (locator: ReturnType<typeof page.locator>) => (await locator.boundingBox())!;
  const first = page.locator("#story");
  expect((await top(corner)).x).toBeGreaterThan((await top(first)).x + (await top(first)).width - 1);
  await page.setViewportSize({ width: 1000, height: 720 });
  expect((await top(corner)).y).toBeLessThan((await top(first)).y);
  expect(Math.round((await top(corner)).x)).toBe(Math.round((await top(first)).x));
  await page.setViewportSize(view);
  // a click opens it large; from the corner, "Change it" opens the section the picture is kept in
  await corner.getByTestId("zoom-open").click();
  await expect(zoom.getByTestId("zoom-image")).toHaveAttribute("src", /^\/api\/assets\/[0-9a-f-]{36}$/);
  await zoom.getByTestId("zoom-close").click();
  await expect(zoom).toHaveCount(0);
  await expect(corner.getByTestId("rail-picture-change")).toHaveText("Change it");
  await corner.getByTestId("rail-picture-change").click();
  await expect(page).toHaveURL(/\?section=production_frame#production_frame$/);
  await expect(page.locator("#production_frame")).toHaveAttribute("open", "");
  await expect(page.getByTestId("shot-still-current")).toHaveCount(1);
  // what was filled in is on the shot: the street is outdoors
  await expect(page.getByLabel("Weather", { exact: true })).toHaveValue("Overcast");
  await expect(page.getByLabel("Movement", { exact: true })).toHaveValue("Static");

  // the looks the pictures were drawn from are locked, and the episode's steps say the pictures are done
  await page.goto(`${base}/looks`);
  await expect(
    page.locator('[data-testid="looks-character"] summary').filter({ hasText: "locked" }).first(),
  ).toBeVisible();
  await page.goto(`${base}/prepare?ep=ep-1`);
  await expect(page.getByTestId("prep-step").nth(4)).toContainText(`${total}/${total} shots have a picture`);
  await expect(page.getByTestId("prep-step").nth(4)).toHaveAttribute("data-done", "true");
  await expect(page.locator("#prep-5")).not.toHaveAttribute("open", "");
});

test("ZZM: someone in the shots has no outfit: one press puts the person the story means in those shots, and they can be drawn", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // a series of its own. The first scene's action speaks of "the coach"; Coach Ida, who has that part, only speaks in
  // the second scene, in the same hall.
  await page.goto("/");
  await page.getByTestId("new-series-title").fill("Stand In");
  await page.locator("#premise").fill("A point guard and the coach who will not let her coast.");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/stand-in\/start/, { timeout: 30_000 });
  const base = "/projects/stand-in";
  await page.goto(`${base}/episodes/ep-1/script`);
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. TEST GAMES HALL - DAY",
        "",
        "Kaede looks to the coach, then ties her shoes at the baseline.",
        "",
        "KAEDE MORI",
        "Ready when you are.",
        "",
        "INT. TEST GAMES HALL - NIGHT",
        "",
        "COACH IDA",
        "Lights out in five.",
        "",
        "KAEDE MORI",
        "One more set.",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });
  await page.goto(`${base}/prepare?ep=ep-1`);
  for (const [key, name] of [
    ["KAEDE MORI", "Kaede Mori"],
    ["COACH IDA", "Coach Ida"],
  ] as const) {
    const person = page.locator(`[data-testid="prep-person"][data-key="${key}"]`);
    await person.getByTestId("prep-person-choice").selectOption("new");
    await person.getByTestId("prep-person-name").fill(name);
  }
  await page.getByTestId("prep-apply").click();
  await expect(page.getByTestId("prep-done")).toHaveText(/2 scenes placed and 3 lines linked/, {
    timeout: 30_000,
  });
  await page.goto(`${base}/looks`);
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("all-looks-plan-go").click();
  const looks = page.getByTestId("all-looks-review");
  await expect(looks).toBeVisible({ timeout: 90_000 });
  await looks.getByTestId("all-looks-apply").click();
  await expect(page.getByTestId("all-looks-applied")).toContainText("Created 4 looks for 2 characters", {
    timeout: 30_000,
  });
  // an old part nobody dressed: a Character called "Coach", with no look and no lines
  await page.goto(`${base}/characters`);
  const fresh = page.locator("form", { has: page.getByRole("button", { name: "Create" }) });
  await fresh.locator('input[name="name"]').fill("Coach");
  await fresh.locator('input[name="role"]').fill("The team's coach");
  await fresh.getByRole("button", { name: "Create" }).click();
  // (a new Character opens on its own page)
  await expect(page).toHaveURL(/\/projects\/stand-in\/characters\/[0-9a-f-]{36}/, { timeout: 30_000 });

  // the shots: the plan reads "the coach" in the first scene's action as that Character, so it is in its shots
  await page.goto(`${base}/episodes/ep-1/shots`);
  const shots = page.getByTestId("all-shots");
  page.once("dialog", (d) => void d.accept());
  await shots.getByTestId("all-shots-plan").click();
  const scene = (n: number) => shots.locator(`[data-testid="all-shots-scene"][data-scene="${n}"]`);
  await expect(scene(1)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await expect(scene(2)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await shots.getByTestId("all-shots-create").click();
  await shots.getByTestId("all-shots-confirm").getByTestId("all-shots-yes").click();
  await expect(shots.getByTestId("all-shots-done")).toHaveText(/^Created \d+ shots in 2 scenes\.$/, {
    timeout: 60_000,
  });

  // the pictures step: once the details are filled in, the shots with the Coach in them cannot be drawn
  await page.goto(`${base}/episodes/ep-1/shots`);
  const panel = page.getByTestId("all-frames");
  const ask = panel.getByTestId("all-frames-confirm");
  await panel.getByTestId("all-frames-fill").click();
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-details-done")).toBeVisible({ timeout: 60_000 });
  const blocked = panel.getByTestId("all-frames-blocked");
  await expect(blocked).toContainText("2 shots can't be drawn yet.");
  await expect(blocked).not.toContainText("Open a shot to fix it");
  await expect(blocked.getByTestId("all-frames-reason")).toHaveText("Coach has no outfit (look) yet: 1A, 1C");
  const inState = (state: string) => panel.locator(`[data-testid="all-frames-shot"][data-state="${state}"]`);
  await expect(inState("blocked")).toHaveCount(2);

  // who it probably is, why, and what one press does
  const fix = panel.locator('[data-testid="all-frames-fix"][data-person="Coach"]');
  await expect(fix).toContainText("Who is Coach in 1A and 1C?");
  const who = fix.getByTestId("all-frames-fix-who");
  await expect(who.locator("option")).toHaveText([
    "Coach Ida (suggested)",
    "Kaede Mori",
    "Nobody: take Coach out",
  ]);
  await expect(who.locator("option:checked")).toHaveText("Coach Ida (suggested)");
  const go = fix.getByTestId("all-frames-fix-go");
  await expect(go).toHaveText("Put Coach Ida in these 2 shots instead · free");
  await expect(fix.getByTestId("all-frames-fix-why")).toHaveText(
    /^Suggested because Coach Ida speaks in other scenes at Test Games Hall\. Coach Ida wears “.+” there\. Nothing else in the shots changes\. If Coach is not one of these people, give Coach an outfit on Looks instead\.$/,
  );
  // the other ways out are one choice away
  await who.selectOption({ label: "Nobody: take Coach out" });
  await expect(go).toHaveText("Take Coach out of these 2 shots · free");
  await go.click();
  // (one of the two shots is the Coach alone: taking him out would leave an empty frame, and that is said first)
  await expect(ask).toContainText("Take Coach out of 1A and 1C? 1 of them will then have nobody in frame.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await expect(inState("blocked")).toHaveCount(2);

  // one press, one question, done
  await who.selectOption({ label: "Coach Ida (suggested)" });
  await go.click();
  await expect(ask).toContainText(
    /^Put Coach Ida in 1A and 1C instead of Coach\? Coach Ida wears ".+" there/,
  );
  await expect(ask).toContainText("Free. Nothing else in these shots changes.");
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-fixed")).toHaveText(
    "Coach Ida is now in 1A and 1C instead of Coach.",
    { timeout: 30_000 },
  );
  await expect(blocked).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-fixes")).toHaveCount(0);
  await expect(inState("blocked")).toHaveCount(0);
  await expect(inState("details")).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-details-done")).toBeVisible();

  // every shot can now be made (with the free test engine here), the two that were held back included
  const total = await panel.getByTestId("all-frames-shot").count();
  await panel.getByTestId("all-frames-engine").selectOption("mock/mock-image-1");
  await expect(panel.getByTestId("all-frames-make")).toHaveText(`Make ${total} pictures · free`);

  // on the shot itself: Coach Ida is in frame, dressed; the Coach is not
  await panel.locator('[data-testid="all-frames-shot"][data-shot="1C"]').click();
  await expect(page).toHaveURL(/\/projects\/stand-in\/episodes\/ep-1\/shots\/[^/]+/, { timeout: 30_000 });
  const cast = page.locator('div[class*="p-2.5"]', {
    has: page.locator('input[name="characterId"]:checked'),
  });
  await expect(cast).toHaveCount(1);
  await expect(cast).toContainText("Coach Ida");
  await expect(cast.locator('select[name^="look:"] option:checked')).toHaveText(/^Test .+ 🔒$/);
});

test("ZZN: a part on the wrong side is pointed out before its pictures are made, and settled scene by scene", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // a series of its own: two leads, a scene each. Both scenes' action says "a teammate", and the only Character of
  // that name is described as Kaede's (and wears her team's outfits)
  await page.goto("/");
  await page.getByTestId("new-series-title").fill("Wrong Side");
  await page.locator("#premise").fill("Two captains, two teams, one court.");
  await page.getByTestId("new-series-create").click();
  await expect(page).toHaveURL(/\/projects\/wrong-side\/start/, { timeout: 30_000 });
  const base = "/projects/wrong-side";
  // made by hand: a Character made here is a lead unless its name says what it is ("Teammate")
  for (const [name, role] of [
    ["Kaede Mori", "Lead, captain of the home team"],
    ["Ren Okada", "Lead, captain of the visitors"],
    ["Teammate", "Kaede's teammate"],
  ] as const) {
    await page.goto(`${base}/characters`);
    const fresh = page.locator("form", { has: page.getByRole("button", { name: "Create" }) });
    await fresh.locator('input[name="name"]').fill(name);
    await fresh.locator('input[name="role"]').fill(role);
    await fresh.getByRole("button", { name: "Create" }).click();
    await expect(page).toHaveURL(/\/projects\/wrong-side\/characters\/[0-9a-f-]{36}/, { timeout: 30_000 });
  }
  await page.goto(`${base}/episodes/ep-1/script`);
  await page
    .locator('textarea[name="scriptText"]')
    .fill(
      [
        "INT. TEST GAMES HALL - DAY",
        "",
        "Kaede ties her shoes at the baseline.",
        "",
        "KAEDE MORI",
        "Ready when you are.",
        "",
        "TEAMMATE",
        "Always.",
        "",
        "INT. TEST RIVAL COURT - DAY",
        "",
        "Ren drives the lane. A teammate claps from the bench.",
        "",
        "REN OKADA",
        "Again.",
        "",
      ].join("\n"),
    );
  await page.getByRole("button", { name: "Save & sync structure" }).click();
  await expect(page.getByText("Saved").first()).toBeVisible({ timeout: 30_000 });
  // the cues are the names of the Characters made above, so their lines are theirs already: only the places are made
  await page.goto(`${base}/prepare?ep=ep-1`);
  await page.getByTestId("prep-apply").click();
  await expect(page.getByTestId("prep-done")).toHaveText(/Made 2 locations\. 2 scenes placed/, {
    timeout: 30_000,
  });
  await page.goto(`${base}/looks`);
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("all-looks-plan-go").click();
  const looks = page.getByTestId("all-looks-review");
  await expect(looks).toBeVisible({ timeout: 90_000 });
  await looks.getByTestId("all-looks-apply").click();
  await expect(page.getByTestId("all-looks-applied")).toContainText("Created 6 looks for 3 characters", {
    timeout: 30_000,
  });
  await page.goto(`${base}/episodes/ep-1/shots`);
  const shots = page.getByTestId("all-shots");
  page.once("dialog", (d) => void d.accept());
  await shots.getByTestId("all-shots-plan").click();
  const planned = (n: number) => shots.locator(`[data-testid="all-shots-scene"][data-scene="${n}"]`);
  await expect(planned(1)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await expect(planned(2)).toHaveAttribute("data-status", "planned", { timeout: 120_000 });
  await shots.getByTestId("all-shots-create").click();
  await shots.getByTestId("all-shots-confirm").getByTestId("all-shots-yes").click();
  await expect(shots.getByTestId("all-shots-done")).toHaveText(/^Created \d+ shots in 2 scenes\.$/, {
    timeout: 60_000,
  });

  // the pictures step: every shot can be drawn, and the Teammate in Ren's scene is pointed out
  await page.goto(`${base}/episodes/ep-1/shots`);
  const panel = page.getByTestId("all-frames");
  const ask = panel.getByTestId("all-frames-confirm");
  await panel.getByTestId("all-frames-fill").click();
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-details-done")).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByTestId("all-frames-blocked")).toHaveCount(0);
  const checks = panel.getByTestId("all-frames-checks");
  await expect(checks).toContainText("Check who is in this scene before making its pictures.");
  const row = panel.locator('[data-testid="all-frames-check"][data-person="Teammate"][data-scene="2"]');
  await expect(panel.getByTestId("all-frames-check")).toHaveCount(1); // not in Kaede's own scene
  await expect(row.getByTestId("all-frames-check-reason")).toHaveText(
    /^Teammate is described as “Kaede's teammate”, but Kaede Mori is not in scene 2: it is Ren Okada’s scene\. In 2A and 2C, wearing “.+”\.$/,
  );
  // nobody fits the part there: taking it out is what one press does
  const who = row.getByTestId("all-frames-fix-who");
  await expect(who.locator("option")).toHaveText(["Ren Okada", "Kaede Mori", "Nobody: take Teammate out"]);
  await expect(who.locator("option:checked")).toHaveText("Nobody: take Teammate out");
  const go = row.getByTestId("all-frames-fix-go");
  await expect(go).toHaveText("Take Teammate out of these 2 shots · free");
  // someone already in one of the shots: said before it is pressed
  await who.selectOption({ label: "Ren Okada" });
  await expect(go).toHaveText("Put Ren Okada in these 2 shots instead · free");
  await expect(row.getByTestId("all-frames-fix-why")).toContainText(
    "Ren Okada is already in 1 of the shots: there Teammate simply leaves.",
  );
  await who.selectOption({ label: "Nobody: take Teammate out" });

  // the pictures about to be made that show the part are counted beside the price
  await panel.getByTestId("all-frames-engine").selectOption("mock/mock-image-1");
  const total = await panel.getByTestId("all-frames-shot").count();
  await expect(panel.getByTestId("all-frames-make")).toHaveText(`Make ${total} pictures · free`);
  await expect(panel.getByTestId("all-frames-unsure")).toHaveText(
    `2 of these ${total} pictures have Teammate in them, still to be checked in step 1. Settle that first, or they are drawn as they are.`,
  );

  // "it's right" is remembered in this browser, and can be taken back
  await row.getByTestId("all-frames-check-ok").click();
  await expect(checks).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-unsure")).toHaveCount(0);
  await page.reload();
  await expect(panel.getByTestId("all-frames-checks-hidden")).toContainText(
    "1 check you said is right is hidden.",
  );
  await expect(checks).toHaveCount(0);
  await panel.getByTestId("all-frames-checks-hidden").getByRole("button", { name: "Show again" }).click();
  await expect(row).toBeVisible();

  // one press, one question: the Teammate leaves Ren's scene and stays in Kaede's
  await go.click();
  await expect(ask).toContainText(
    "Take Teammate out of 2A and 2C? 1 of them will then have nobody in frame. Free. Nothing else in these shots changes.",
  );
  await ask.getByTestId("all-frames-yes").click();
  await expect(panel.getByTestId("all-frames-fixed")).toHaveText("Teammate is no longer in 2A and 2C.", {
    timeout: 30_000,
  });
  await expect(checks).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-checks-hidden")).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-blocked")).toHaveCount(0);
  await expect(panel.getByTestId("all-frames-details-done")).toBeVisible();
  const castOf = async (code: string) => {
    await page.goto(`${base}/episodes/ep-1/shots`);
    await panel.locator(`[data-testid="all-frames-shot"][data-shot="${code}"]`).click();
    await expect(page).toHaveURL(/\/projects\/wrong-side\/episodes\/ep-1\/shots\/[^/]+/, { timeout: 30_000 });
    // (the section is folded: read the text, which a folded section still has)
    return page
      .locator('div[class*="p-2.5"]', { has: page.locator('input[name="characterId"]:checked') })
      .evaluateAll((boxes) => boxes.map((b) => (b.querySelector("label")?.textContent ?? "").trim()));
  };
  expect((await castOf("2A")).join(" ")).toMatch(/^Ren Okada/);
  expect(await castOf("2C")).toEqual([]);
  expect((await castOf("1A")).join(" ")).toContain("Teammate");
});
