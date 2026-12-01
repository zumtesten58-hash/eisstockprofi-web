import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { HttpsError, onCall } from "firebase-functions/v2/https";

initializeApp({
  databaseURL: "https://eisstock-live-default-rtdb.europe-west1.firebasedatabase.app"
});

const ROOM_CODE_PATTERN = /^(?:[A-Z0-9]{6,12}|[A-Za-z0-9!_-]{8})$/;

export const deleteRoomIfAllowed = onCall(
  { region: "europe-west1" },
  async request => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Du musst angemeldet sein.");
    }

    const roomCode = String(request.data?.roomCode || "").trim();
    if (!ROOM_CODE_PATTERN.test(roomCode)) {
      throw new HttpsError("invalid-argument", "Der Raumcode ist ungültig.");
    }

    const roomRef = getDatabase().ref(`rooms/${roomCode}`);
    const result = await roomRef.transaction(current => {
      if (!current) return;

      const meta = current.meta || {};
      const originalCreatorUid = meta.creatorUid || meta.ownerUid || "";
      const members = current.members && typeof current.members === "object"
        ? current.members
        : {};
      const memberIds = Object.keys(members);
      const ownMember = members[uid];

      // The creator may delete regardless of whether they are still a member.
      // Otherwise, only the sole remaining non-viewer member may delete.
      const isOriginalCreator = originalCreatorUid === uid;
      const isSoleRemainingMember =
        memberIds.length === 1 &&
        memberIds[0] === uid &&
        Boolean(ownMember) &&
        ownMember.role !== "viewer";

      if (!isOriginalCreator && !isSoleRemainingMember) return;
      return null;
    });

    if (!result.committed) {
      if (!result.snapshot.exists()) {
        throw new HttpsError("not-found", `Der Raum ${roomCode} existiert nicht mehr.`);
      }
      throw new HttpsError(
        "permission-denied",
        "Nur der ursprüngliche Ersteller oder der letzte verbliebene, nicht schreibgeschützte Teilnehmer darf den Raum löschen."
      );
    }

    return { deleted: true, roomCode };
  }
);
