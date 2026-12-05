export const SPOTIFY_LIKED_SONGS_ID = "liked-songs";
export const SPOTIFY_LIKED_SONGS_URI = "spotify:collection:tracks";

export const likedSongsCollection = {
  id: SPOTIFY_LIKED_SONGS_ID,
  uri: SPOTIFY_LIKED_SONGS_URI,
  kind: "liked-songs",
  name: "Liked Songs",
  description: "Songs saved to your Spotify library.",
  imageUrl: null,
  trackCount: null,
  owner: "You",
  ownerId: "",
  collaborative: false,
  isPublic: null,
  canAddTracks: true,
  canRemoveTracks: true,
  canEditDetails: false,
  canDelete: false,
} as const;
