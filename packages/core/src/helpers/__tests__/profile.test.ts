import { describe, expect, it } from "vitest";
import { FakeUser } from "../../__tests__/fixtures.js";
import { kinds } from "../event.js";
import { npubEncode } from "../pointers.js";
import { getDisplayName, getProfileContent, getProfilePicture, isValidProfile, ProfileContent } from "../profile.js";

const user = new FakeUser();
const event = user.profile({
  name: "Test User",
  display_name: "Test User",
  about: "Test User",
  picture: "https://example.com/picture.png",
});

describe("getProfileContent", () => {
  it("should return undefined when the content is not a JSON object", () => {
    for (const content of ["5", "true", '"text"', '["name"]']) {
      const event = user.event({ kind: kinds.Metadata, content });

      expect(getProfileContent(event)).toBeUndefined();
      expect(isValidProfile(event)).toBe(false);
    }
  });

  it("should drop text fields that are not strings", () => {
    const textFields = [
      "name",
      "username",
      "display_name",
      "displayName",
      "about",
      "image",
      "picture",
      "banner",
      "website",
      "lud06",
      "lud16",
      "nip05",
    ];

    for (const field of textFields) {
      for (const value of [5, true, null, ["a"], {}, { toString: 5 }]) {
        const event = user.profile({ bot: true, [field]: value });
        expect(getProfileContent(event)).toEqual({ bot: true });
      }
    }
  });

  it("should keep valid text fields and all other fields", () => {
    const content = {
      name: "alice",
      about: "",
      website: "https://example.com",
      nip05: "alice@example.com",
      bot: false,
      birthday: { year: 2000 },
      languages: ["en"],
      custom: 5,
    };

    expect(getProfileContent(user.profile(content))).toEqual(content);
  });

  it("should add the missing protocol to website", () => {
    expect(getProfileContent(user.profile({ website: "example.com" }))?.website).toBe("https://example.com");
  });
});

describe("getProfilePicture", () => {
  it("should return fallback when the picture of a profile event is not a string", () => {
    expect(getProfilePicture(user.profile({ picture: 5 }), "fallback")).toBe("fallback");
  });
});

describe("getDisplayName", () => {
  it("should return undefined when metadata is undefined and no fallback is provided", () => {
    expect(getDisplayName(undefined)).toBeUndefined();
  });

  it("should return fallback when metadata is undefined", () => {
    expect(getDisplayName(undefined, "fallback")).toBe("fallback");
  });

  it("should return display_name from ProfileContent", () => {
    const profile: ProfileContent = {
      display_name: "Display Name",
      name: "Name",
    };
    expect(getDisplayName(profile)).toBe("Display Name");
  });

  it("should return displayName from ProfileContent if display_name is not available", () => {
    const profile: ProfileContent = {
      displayName: "Display Name",
      name: "Name",
    };
    expect(getDisplayName(profile)).toBe("Display Name");
  });

  it("should return name from ProfileContent if display_name and displayName are not available", () => {
    const profile: ProfileContent = {
      name: "Name",
    };
    expect(getDisplayName(profile)).toBe("Name");
  });

  it("should return fallback if no name properties are available in ProfileContent", () => {
    const profile: ProfileContent = {
      about: "About me",
    };
    expect(getDisplayName(profile, "fallback")).toBe("fallback");
  });

  it("should trim the returned name", () => {
    const profile: ProfileContent = {
      name: "  Name with spaces  ",
    };
    expect(getDisplayName(profile)).toBe("Name with spaces");
  });

  it("should extract profile content from a valid profile event", () => {
    expect(getDisplayName(event)).toBe("Test User");
  });

  it("should skip names that are not strings in a profile event", () => {
    expect(getDisplayName(user.profile({ display_name: {}, name: "Name" }))).toBe("Name");
  });

  it("should use npub as fallback for invalid profile event", async () => {
    const npub = npubEncode(user.pubkey);
    const expectedFallback = `${npub.slice(0, 5 + 4)}…${npub.slice(-4)}`;

    expect(getDisplayName(user.profile({}))).toBe(expectedFallback);
  });

  it("should use provided fallback for invalid profile event", () => {
    const event = {
      kind: kinds.Metadata,
      pubkey: "pubkey123",
      id: "id123",
      sig: "sig123",
      created_at: 123,
      tags: [],
      content: "Invalid JSON",
    };
    expect(getDisplayName(event, "Custom Fallback")).toBe("Custom Fallback");
  });
});
