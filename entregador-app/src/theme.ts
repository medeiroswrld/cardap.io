import { StyleSheet } from "react-native";

export const colors = { brand: "#c2410c", bg: "#fffaf5", surface: "#ffffff", text: "#1c1917", muted: "#78716c", line: "#e7e5e4", danger: "#b91c1c", ok: "#15803d" };

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, padding: 20, paddingTop: 56 },
  h1: { fontSize: 24, fontWeight: "700", color: colors.text, marginBottom: 8 },
  p: { fontSize: 16, color: colors.text, lineHeight: 22, marginBottom: 12 },
  muted: { fontSize: 14, color: colors.muted, marginBottom: 8 },
  card: { backgroundColor: colors.surface, borderRadius: 12, borderWidth: 1, borderColor: colors.line, padding: 16, marginBottom: 12 },
  btn: { minHeight: 48, borderRadius: 12, backgroundColor: colors.brand, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, marginTop: 8 },
  btnText: { color: "#fff", fontSize: 16, fontWeight: "700" },
  btnGhost: { minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, marginTop: 8 },
  btnGhostText: { color: colors.text, fontSize: 16, fontWeight: "600" },
  input: { minHeight: 52, borderRadius: 12, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, fontSize: 24, letterSpacing: 6, textAlign: "center", color: colors.text },
  error: { color: colors.danger, fontSize: 14, marginTop: 8 },
  notice: { backgroundColor: "#fef3c7", borderRadius: 12, padding: 12, marginBottom: 12 },
  noticeText: { color: "#78350f", fontSize: 14, lineHeight: 20 },
  row: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
});
