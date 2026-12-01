const express = require("express");
const { serverError } = require("../lib/http");
const supabase = require("../supabaseClient");
const { decrypt } = require("../tokenCrypto");
const figma = require("../figmaService");
const { ensureFreshToken, syncNewFile } = require("../syncService");
const { invalidateOwner } = require("../activityStore");
const { getSessionUser, clearSessionCookie } = supabase;
const { isValidFileKey } = require("../lib/fileKeys");
const router = express.Router();

// GET /api/user/me -> current connected user (from session cookie), or 401.
router.get("/me", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { data: user, error } = await supabase
      .from("users")
      .select("figma_user_id, handle, display_name, img_url, profile_slug, public_enabled")
      .eq("id", session.id)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(401).json({ error: "Not authenticated" });

    res.json({
      figma_user_id: user.figma_user_id,
      handle: user.handle || user.display_name || null,
      img_url: user.img_url || null,
      profile_slug: user.profile_slug || null,
      public_enabled: !!user.public_enabled,
    });
  } catch (err) {
    serverError(res, err);
  }
});

// GET /api/user/connection -> what Fimanu is allowed to read from Figma.
// Tokens are never returned; only the granted scopes and when the account connected.
router.get("/connection", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { data: user, error } = await supabase
      .from("users")
      .select("scopes, created_at")
      .eq("id", session.id)
      .maybeSingle();
    if (error) throw error;
    if (!user) return res.status(401).json({ error: "Not authenticated" });

    res.json({
      scopes: user.scopes ? String(user.scopes).split(/[\s,]+/).filter(Boolean) : [],
      connected_at: user.created_at || null,
    });
  } catch (err) {
    serverError(res, err);
  }
});

// Page through a query so exports aren't truncated at the API's row limit.
async function fetchAll(buildQuery) {
  const PAGE = 1000;
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery().range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...data);
    if (data.length < PAGE) break;
  }
  return out;
}

// GET /api/user/export -> everything Fimanu stores for this account, as a JSON
// download. Excludes tokens and other people's comment text.
router.get("/export", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { data: user, error: userErr } = await supabase
      .from("users")
      .select("figma_user_id, handle, display_name, profile_slug, public_enabled, scopes, created_at")
      .eq("id", session.id)
      .maybeSingle();
    if (userErr) throw userErr;
    if (!user) return res.status(401).json({ error: "Not authenticated" });

    const files = await fetchAll(() =>
      supabase
        .from("figma_files")
        .select("id, file_key, name, project_name, last_modified, archived_at, last_synced_at, created_at")
        .eq("owner_user_id", session.id)
        .order("created_at", { ascending: true }),
    );
    const ids = files.map((f) => f.id);
    const keyById = Object.fromEntries(files.map((f) => [f.id, f.file_key]));

    let versions = [];
    if (ids.length) {
      versions = (
        await fetchAll(() =>
          supabase
            .from("file_versions")
            .select("file_id, version_id, label, description, created_at, created_by_handle")
            .in("file_id", ids)
            .order("created_at", { ascending: true }),
        )
      ).map(({ file_id, ...v }) => ({ file_key: keyById[file_id], ...v }));
    }

    const dailyCounts = {};
    for (const v of versions) {
      const key = `${v.file_key} ${v.created_at.slice(0, 10)}`;
      dailyCounts[key] = (dailyCounts[key] || 0) + 1;
    }
    const daily = Object.entries(dailyCounts).map(([key, version_count]) => {
      const [file_key, activity_date] = key.split(" ");
      return { file_key, activity_date, version_count };
    });

    const payload = {
      exported_at: new Date().toISOString(),
      account: user,
      files: files.map(({ id, ...f }) => f),
      versions,
      daily_activity: daily,
    };

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="fimanu-export.json"');
    res.send(JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error("[/api/user/export] Error:", err.message);
    serverError(res, err);
  }
});

// POST /api/user/logout -> ends this account's sessions and clears the cookie.
// Bumping session_version invalidates every outstanding ft_session JWT for the
// account (sessionGuard rejects old versions), not just this browser's copy.
router.post("/logout", async (req, res) => {
  const session = getSessionUser(req);
  if (session) {
    const { error } = await supabase
      .from("users")
      .update({ session_version: session.session_version + 1 })
      .eq("id", session.id);
    if (error) console.error("[/api/user/logout] Could not revoke sessions:", error.message);
  }
  clearSessionCookie(res);
  res.json({ success: true });
});

// POST /api/user/files -> add a tracked file for the session user.
router.post("/files", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { fileKey } = req.body || {};
    if (!fileKey) return res.status(400).json({ error: "Missing fileKey" });
    // Interpolated into the Figma API path, so only accept a real file key.
    if (!isValidFileKey(fileKey)) return res.status(400).json({ error: "Invalid fileKey" });

    // Fetch the session user's token (refreshing if expired, like the sync path).
    const { data: user, error: uErr } = await supabase
      .from("users")
      .select("id, access_token, refresh_token, token_expires_at")
      .eq("id", session.id)
      .maybeSingle();
    if (uErr) throw uErr;
    if (!user?.access_token) return res.status(401).json({ error: "No access token for user" });

    user.access_token = decrypt(user.access_token);
    user.refresh_token = decrypt(user.refresh_token);
    const token = await ensureFreshToken(user);

    // Fetch metadata synchronously so we can report real success/failure instead
    // of an optimistic 202 that silently swallows Figma errors.
    let meta;
    try {
      meta = await figma.getFileMeta(fileKey, token);
    } catch (err) {
      const status = err.response?.status;
      if (status === 404) {
        return res.status(404).json({ error: "File not found. Check that the file key or link is correct." });
      }
      if (status === 403) {
        return res.status(403).json({ error: "Your Figma account doesn't have access to this file." });
      }
      const detail = err.response?.data?.err || err.response?.data?.message || err.message;
      return res.status(502).json({ error: `Couldn't look up that file on Figma: ${detail}` });
    }

    const { data: saved, error: upsertErr } = await supabase
      .from("figma_files")
      .upsert(
        {
          owner_user_id: user.id,
          file_key: fileKey,
          name: meta.name,
          thumbnail_url: meta.thumbnailUrl,
          last_modified: meta.lastModified,
          updated_at: new Date().toISOString(),
          last_synced_at: new Date().toISOString(),
        },
        { onConflict: "owner_user_id,file_key" },
      )
      .select("id")
      .single();
    if (upsertErr) throw upsertErr;
    invalidateOwner(user.id);

    res.status(201).json({
      success: true,
      file: {
        file_key: fileKey,
        name: meta.name,
        thumbnail_url: meta.thumbnailUrl,
        last_modified: meta.lastModified,
      },
    });

    // Pull version history in the background (best-effort).
    syncNewFile(saved.id);
  } catch (err) {
    console.error("[/api/user/files] Error:", err.message);
    serverError(res, err);
  }
});

// PATCH /api/user/files/:fileKey -> archive/unarchive one of the session user's files.
router.patch("/files/:fileKey", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { fileKey } = req.params;
    if (!fileKey) return res.status(400).json({ error: "Missing fileKey" });

    const { archived } = req.body || {};
    if (typeof archived !== "boolean") {
      return res.status(400).json({ error: "Missing or invalid 'archived' boolean" });
    }

    const { data: updated, error: updateErr } = await supabase
      .from("figma_files")
      .update({ archived_at: archived ? new Date().toISOString() : null })
      .eq("owner_user_id", session.id)
      .eq("file_key", fileKey)
      .select("id");

    if (updateErr) throw updateErr;
    if (!updated || updated.length === 0) {
      return res.status(404).json({ error: "File not found" });
    }
    invalidateOwner(session.id);
    res.json({ success: true, archived });
  } catch (err) {
    console.error("[/api/user/files/:fileKey PATCH] Error:", err.message);
    serverError(res, err);
  }
});

// DELETE /api/user/files/:fileKey -> remove one of the session user's files.
router.delete("/files/:fileKey", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { fileKey } = req.params;
    if (!fileKey) return res.status(400).json({ error: "Missing fileKey" });

    const { error: deleteErr } = await supabase
      .from("figma_files")
      .delete()
      .eq("owner_user_id", session.id)
      .eq("file_key", fileKey);

    if (deleteErr) throw deleteErr;
    invalidateOwner(session.id);
    res.json({ success: true, message: "File untracked successfully" });
  } catch (err) {
    console.error("[/api/user/files/:fileKey] Error:", err.message);
    serverError(res, err);
  }
});

// POST /api/user/disconnect -> delete ONLY the session user + their files.
router.post("/disconnect", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    // Delete this user's files first (cascades to file_versions + daily_activity).
    const { error: fileError } = await supabase
      .from("figma_files")
      .delete()
      .eq("owner_user_id", session.id);
    if (fileError) throw fileError;

    // Delete the user row.
    const { error: userError } = await supabase
      .from("users")
      .delete()
      .eq("id", session.id);
    if (userError) throw userError;
    invalidateOwner(session.id);

    clearSessionCookie(res);
    res.json({ success: true, message: "Disconnected and removed your data" });
  } catch (err) {
    console.error("[/api/user/disconnect] Error:", err.message);
    serverError(res, err);
  }
});

// PUT /api/user/profile -> update profile_slug / public_enabled.
router.put("/profile", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { profile_slug, public_enabled } = req.body || {};
    const update = {};

    if (profile_slug !== undefined) {
      if (profile_slug === null || profile_slug === "") {
        update.profile_slug = null;
      } else {
        const slug = String(profile_slug).trim().toLowerCase();
        // URL-safe: lowercase letters, digits and hyphens; 2-50 chars; no leading/trailing hyphen.
        if (!/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(slug)) {
          return res.status(400).json({
            error:
              "Invalid slug. Use 2-50 chars: lowercase letters, numbers, hyphens (no leading/trailing hyphen).",
          });
        }
        // Uniqueness check (exclude self).
        const { data: existing, error: exErr } = await supabase
          .from("users")
          .select("id")
          .eq("profile_slug", slug)
          .neq("id", session.id)
          .maybeSingle();
        if (exErr) throw exErr;
        if (existing) return res.status(409).json({ error: "Slug already taken" });
        update.profile_slug = slug;
      }
    }

    if (public_enabled !== undefined) {
      update.public_enabled = !!public_enabled;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: "Nothing to update" });
    }

    const { data: user, error } = await supabase
      .from("users")
      .update(update)
      .eq("id", session.id)
      .select("figma_user_id, handle, display_name, img_url, profile_slug, public_enabled")
      .single();

    if (error) throw error;

    res.json({
      figma_user_id: user.figma_user_id,
      handle: user.handle || user.display_name || null,
      img_url: user.img_url || null,
      profile_slug: user.profile_slug || null,
      public_enabled: !!user.public_enabled,
    });
  } catch (err) {
    console.error("[/api/user/profile] Error:", err.message);
    serverError(res, err);
  }
});

module.exports = router;
