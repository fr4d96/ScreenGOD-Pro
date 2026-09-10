// Builds the /media/<roomId>/<path> URLs that every client uses to fetch a
// room's files.
//
// It exists because the obvious `/media/${room.id}/${relativePath}` is wrong
// for real filenames. A video imported as
//
//   "Y2Mate.is - Definitely 😘 #steveharvey #mountainlife #india ....mp4"
//
// produced a URL the browser cut at the first "#" - everything after it is a
// fragment, never sent to the server - so the request was for a file that does
// not exist and the intro video failed to load. Spaces, "?", "%" and non-ASCII
// names have the same problem in different ways.
//
// Each SEGMENT is encoded, never the whole path, so the "/" separators of a
// nested path survive. The server's resolvers (resolveMediaFile,
// mediaUrlToAbsolute) already decodeURIComponent, so this is symmetric with
// what reads it back.

function encodeSegments(relativePath) {
  return String(relativePath)
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

// `room` may be a Room or a bare id.
function mediaUrl(room, relativePath) {
  const roomId = typeof room === "string" ? room : room.id;
  const encoded = encodeSegments(relativePath);
  return encoded ? `/media/${encodeURIComponent(roomId)}/${encoded}` : `/media/${encodeURIComponent(roomId)}`;
}

module.exports = { mediaUrl, encodeSegments };
