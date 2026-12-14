import { InMemoryStorageAdapter } from "nostr-double-ratchet";
import { describe, expect, it } from "vitest";
import { getNdrGroupConversationId, NdrHistory, type StoredNdrMessage } from "../history.js";

const alice = "a".repeat(64);
const bob = "b".repeat(64);

function message(overrides: Partial<StoredNdrMessage> = {}): StoredNdrMessage {
  return {
    id: "m1",
    conversationId: bob,
    content: "hello",
    sender: alice,
    createdAt: 100,
    delivery: "queued",
    ...overrides,
  };
}

describe("NdrHistory", () => {
  it("restores stored messages and ignores replayed rumors", async () => {
    const storage = new InMemoryStorageAdapter();
    const history = new NdrHistory(storage, () => 1000);

    expect(await history.addMessage(message())).toBe(true);
    expect(await history.addMessage(message({ content: "replayed" }))).toBe(false);

    const restored = new NdrHistory(storage, () => 1000);
    await restored.restore();
    expect(restored.messages(bob).map((m) => m.content)).toEqual(["hello"]);
  });

  it("restores message attachments", async () => {
    const storage = new InMemoryStorageAdapter();
    const attachments = [{ url: "https://files.example.com/a", type: "image/png", decryptionKey: "11".repeat(32) }];
    await new NdrHistory(storage, () => 1000).addMessage(message({ attachments }));

    const restored = new NdrHistory(storage, () => 1000);
    await restored.restore();
    expect(restored.messages(bob)[0].attachments).toEqual(attachments);
  });

  it("restores custom emoji definitions", async () => {
    const storage = new InMemoryStorageAdapter();
    const emojis = [{ shortcode: "wave", url: "https://example.com/wave.png" }];
    await new NdrHistory(storage, () => 1000).addMessage(message({ content: ":wave:", emojis }));

    const restored = new NdrHistory(storage, () => 1000);
    await restored.restore();
    expect(restored.messages(bob)[0].emojis).toEqual(emojis);
  });

  it("applies reactions that arrive before their message", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);

    await history.addReaction(bob, { id: "r1", target: "m1", content: "+", sender: bob });
    await history.addReaction(bob, { id: "r1", target: "m1", content: "+", sender: bob });
    await history.addReaction(bob, { id: "r2", target: "m1", content: "+", sender: alice });
    await history.addMessage(message());

    expect(history.messages(bob)[0].reactions).toEqual({ "+": [bob, alice] });
  });

  it("advances sent messages through relay and peer receipts without regressing", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    await history.addMessage(message());

    await history.advanceDelivery("m1", "published");
    expect(history.messages(bob)[0].delivery).toBe("published");

    await history.addReceipt(bob, ["m1"], "seen");
    await history.addReceipt(bob, ["m1"], "delivered");
    expect(history.messages(bob)[0].delivery).toBe("seen");

    await history.advanceDelivery("m1", "published");
    expect(history.messages(bob)[0].delivery).toBe("seen");
  });

  it("never applies receipts to incoming messages", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    await history.addMessage(message({ sender: bob, delivery: "received" }));
    await history.addReceipt(bob, ["m1"], "seen");

    expect(history.messages(bob)[0].delivery).toBe("received");
  });

  it("counts unread incoming messages until they are marked read", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    await history.addMessage(message({ id: "m1", sender: bob, delivery: "received", createdAt: 100 }));
    await history.addMessage(message({ id: "m2", sender: bob, delivery: "received", createdAt: 200 }));
    await history.addMessage(message({ id: "m3", createdAt: 300 }));

    expect(history.conversations()[0]).toMatchObject({ id: bob, type: "direct", unread: 2 });

    await history.markRead(bob, 100);
    expect(history.conversations()[0].unread).toBe(1);
    expect(history.conversations()[0].lastMessage?.id).toBe("m3");
  });

  it("purges expired messages on restore and hides them before then", async () => {
    const storage = new InMemoryStorageAdapter();
    let now = 1000;
    const history = new NdrHistory(storage, () => now);
    await history.addMessage(message({ expiresAt: 1500 }));
    expect(history.messages(bob)).toHaveLength(1);

    now = 2000;
    expect(history.messages(bob)).toHaveLength(0);

    const restored = new NdrHistory(storage, () => now);
    await restored.restore();
    expect(await storage.list("app/messages/")).toEqual([]);
  });

  it("lists groups as conversations and removes their history with them", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    const data = { id: "g1", name: "Team", members: [alice, bob], admins: [alice], createdAt: 50_000 };
    const conversationId = getNdrGroupConversationId("g1");

    await history.putGroup({ data, revision: 1, createdBy: alice });
    await history.addMessage(message({ conversationId }));
    expect(history.conversations().map((c) => c.type)).toEqual(["group"]);

    await history.removeGroup("g1");
    expect(history.conversations()).toEqual([]);
  });

  it.each(["subclass", "instance"])("uses the public messages override on a %s when summarizing", async (override) => {
    const reads: string[] = [];

    class FilteredHistory extends NdrHistory {
      override messages(conversationId: string) {
        reads.push(conversationId);
        return super.messages(conversationId).filter((entry) => entry.id !== "hidden");
      }
    }

    const History = override === "subclass" ? FilteredHistory : NdrHistory;
    const history = new History(new InMemoryStorageAdapter(), () => 1000);
    if (override === "instance") {
      const originalMessages = history.messages.bind(history);
      history.messages = (conversationId) => {
        reads.push(conversationId);
        return originalMessages(conversationId).filter((entry) => entry.id !== "hidden");
      };
    }

    await history.addMessage(message({ id: "visible" }));
    await history.addMessage(message({ id: "hidden", createdAt: 200, delivery: "received" }));
    await history.addMessage(message({ id: "other", conversationId: alice, createdAt: 150, delivery: "received" }));

    const summaries = history.conversations();
    expect(reads).toEqual([bob, alice]);
    expect(summaries.map((summary) => summary.id)).toEqual([alice, bob]);
    expect(summaries[0]).toMatchObject({ unread: 1, lastMessage: { id: "other" } });
    expect(summaries[1]).toMatchObject({ unread: 0, lastMessage: { id: "visible" } });
  });

  it("hydrates summaries without mixing reactions, receipts, or read states between conversations", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    await history.addMessage(message({ id: "shared", delivery: "received", sender: bob }));
    await history.addMessage(message({ id: "shared", conversationId: alice }));
    await history.addReaction(bob, { id: "r1", target: "shared", content: "+", sender: alice });
    await history.addReaction(bob, { id: "r2", target: "shared", content: "+", sender: alice });
    await history.addReaction(alice, { id: "r3", target: "shared", content: "-", sender: bob });
    await history.addReceipt(bob, ["shared"], "seen");
    await history.addReceipt(alice, ["shared"], "seen");
    await history.markRead(alice, 100);

    const summaries = history.conversations();
    expect(summaries.map((summary) => summary.id)).toEqual([bob, alice]);
    expect(summaries[0]).toMatchObject({
      unread: 1,
      lastMessage: { delivery: "received", reactions: { "+": [alice] } },
    });
    expect(summaries[1]).toMatchObject({
      unread: 0,
      lastMessage: { delivery: "seen", reactions: { "-": [bob] } },
    });
    for (const summary of summaries) expect(summary.lastMessage).toEqual(history.messages(summary.id)[0]);
  });

  it("preserves nested group prefixes and message keys without including sibling groups", async () => {
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => 1000);
    const parent = getNdrGroupConversationId("team");
    const nested = getNdrGroupConversationId("team/room");
    const sibling = getNdrGroupConversationId("team/roommate");

    for (const id of ["team", "team/room", "team/roommate", "empty"]) {
      await history.putGroup({
        data: { id, name: id, members: [alice, bob], admins: [alice], createdAt: 50_000 },
        revision: 1,
        createdBy: alice,
      });
    }
    await history.addMessage(message({ id: "nested/message", conversationId: nested, delivery: "received" }));
    await history.addMessage(message({ id: "sibling", conversationId: sibling, createdAt: 200 }));
    await history.addReaction(nested, { id: "nested/reaction", target: "nested/message", content: "+", sender: bob });
    await history.addReceipt(nested, ["nested/message"], "seen");
    await history.markRead(nested, 100);

    const summaries = history.conversations();
    expect(summaries.map((summary) => summary.id)).toEqual([parent, sibling, nested, "group:empty"]);
    expect(summaries.find((summary) => summary.id === parent)).toMatchObject({
      unread: 1,
      lastMessage: { id: "sibling" },
    });
    expect(summaries.find((summary) => summary.id === nested)).toMatchObject({
      type: "group",
      groupId: "team/room",
      unread: 0,
      lastMessage: { id: "nested/message", delivery: "received", reactions: { "+": [bob] } },
    });
    expect(summaries.find((summary) => summary.id === sibling)?.lastMessage?.reactions).toEqual({});
    expect(summaries.find((summary) => summary.id === "group:empty")?.lastMessage).toBeUndefined();
    for (const summary of summaries) expect(summary.lastMessage).toEqual(history.messages(summary.id)[0]);
  });

  it("recomputes summaries at expiry and restores read markers, receipts, and nested reactions", async () => {
    const storage = new InMemoryStorageAdapter();
    let now = 1000;
    const history = new NdrHistory(storage, () => now);
    const conversationId = getNdrGroupConversationId("team/room");
    await history.putGroup({
      data: { id: "team/room", name: "Team", members: [alice, bob], admins: [alice], createdAt: 50_000 },
      revision: 1,
      createdBy: alice,
    });
    await history.addMessage(message({ id: "older", conversationId, createdAt: 100 }));
    await history.addMessage(
      message({ id: "expiring", conversationId, createdAt: 200, delivery: "received", expiresAt: 1500 }),
    );
    await history.addReaction(conversationId, { id: "r1", target: "older", content: "+", sender: bob });
    await history.addReceipt(conversationId, ["older"], "seen");
    await history.markRead(conversationId, 150);
    expect(history.conversations().find((summary) => summary.id === conversationId)).toMatchObject({
      unread: 1,
      lastMessage: { id: "expiring" },
    });

    now = 1500;
    const beforeRestore = history.conversations();
    expect(beforeRestore.find((summary) => summary.id === conversationId)).toMatchObject({
      unread: 0,
      lastMessage: { id: "older", delivery: "seen", reactions: { "+": [bob] } },
    });

    const restored = new NdrHistory(storage, () => now);
    await restored.restore();
    expect(restored.conversations()).toEqual(beforeRestore);
    expect(restored.lastRead(conversationId)).toBe(150);
    expect(await storage.get(`app/messages/${conversationId}/expiring`)).toBeUndefined();
    await restored.addMessage(message({ id: "already-read", conversationId, createdAt: 150, delivery: "received" }));
    expect(restored.conversations().find((summary) => summary.id === conversationId)?.unread).toBe(0);
    await restored.addMessage(message({ id: "unread", conversationId, createdAt: 151, delivery: "received" }));
    expect(restored.conversations().find((summary) => summary.id === conversationId)?.unread).toBe(1);

    await restored.removeGroup("team/room");
    expect(restored.conversations()).toEqual([]);
    expect(restored.lastRead(conversationId)).toBe(0);
  });

  it("refreshes scoped summaries on each history change without retaining removed or expired messages", async () => {
    let now = 1000;
    const history = new NdrHistory(new InMemoryStorageAdapter(), () => now);
    const updates: ReturnType<NdrHistory["conversations"]>[] = [];
    const subscription = history.changes$.subscribe(() => updates.push(history.conversations()));

    try {
      await history.addMessage(message({ delivery: "received", expiresAt: 1500 }));
      expect(updates.at(-1)?.[0]).toMatchObject({ unread: 1, lastMessage: { id: "m1" } });
      await history.markRead(bob, 100);
      expect(updates.at(-1)?.[0]?.unread).toBe(0);
      await history.addMessage(message({ id: "m2", createdAt: 200, delivery: "received", expiresAt: 1500 }));
      expect(updates.at(-1)?.[0]).toMatchObject({ unread: 1, lastMessage: { id: "m2" } });

      now = 1500;
      // Expired-only conversations remain until their stored messages are purged.
      expect(history.conversations()).toEqual([
        { id: bob, type: "direct", groupId: undefined, lastMessage: undefined, unread: 0 },
      ]);
      await history.purgeExpired();
      expect(updates.at(-1)).toEqual([]);
      await history.addMessage(message({ id: "m3" }));
      await history.clearConversation(bob);
      expect(updates.at(-1)).toEqual([]);
      expect(updates[1][0].lastMessage?.id).toBe("m1");
    } finally {
      subscription.unsubscribe();
    }
  });
});
