import { describe, expect, it } from "vitest";
import { filmPace, filmTimeLeft, roughDuration } from "../film-pace";

const at = (minutes: number[]) =>
  minutes.map((m) => new Date(Date.UTC(2026, 11, 4, 2, 0) + m * 60_000).toISOString());

describe("a Film run's pace", () => {
  it("is the median time between one clip finishing and the next", () => {
    // as on the hosted project: Runway, one after another, about 80–95 s apart
    expect(filmPace(at([0, 1.5, 3, 4.4, 6, 7.5]))).toBe(90);
  });
  it("leaves out pauses (nothing being filmed), and makes no pace up from too few clips", () => {
    expect(filmPace(at([0, 1.5, 3, 4.5, 120, 121.5]))).toBe(90);
    expect(filmPace(at([0, 1.5, 3]))).toBeNull();
    expect(filmPace([])).toBeNull();
  });
});

describe("time left", () => {
  it("goes by the pace; else each clip's usual time, one after another; else nothing", () => {
    expect(filmTimeLeft(167, 84, 95)).toBe(167 * 84);
    expect(filmTimeLeft(10, null, 95)).toBe(950);
    expect(filmTimeLeft(10, null, null)).toBeNull();
    expect(filmTimeLeft(0, null, null)).toBe(0);
  });
  it("is said roughly", () => {
    expect(roughDuration(40)).toBe("about a minute");
    expect(roughDuration(3000)).toBe("about 50 minutes");
    expect(roughDuration(167 * 84)).toBe("about 3 h 55 min");
    expect(roughDuration(7200)).toBe("about 2 h");
  });
});
