import express from "express";
import cors from "cors";
import pool from "./db.js";

const app = express();

app.use(cors());
app.use(express.json());

// ----------------------------------------------------
// 0. 한국어 비속어 필터링 함수 (정규식 기반)
// ----------------------------------------------------
const BAD_WORDS = [
  "바보", "멍청이", "시발", "씨발", "개새끼", "새끼", "좆까", "좆", 
  "시발새끼", "미친놈", "미친년", "ㅅㅂ", "ㅂㅅ", "병신", "병신새끼",
  "fuck", "shit", "asshole"
];

function filterKoreanBadWords(text) {
  if (!text) return text;
  let cleanText = text;
  BAD_WORDS.forEach((word) => {
    // 특수문자/대소문자 구분 없이 찾아서 글자 수만큼 * 로 치환
    const regex = new RegExp(word, "gi");
    cleanText = cleanText.replace(regex, "*".repeat(word.length));
  });
  return cleanText;
}

// ----------------------------------------------------
// 1. [GET /stats] 통계 정보 조회
// ----------------------------------------------------
app.get("/stats", async (req, res) => {
  try {
    const statsQuery = `
      SELECT 
        (SELECT COUNT(*)::int FROM messages) AS total_messages,
        (SELECT COUNT(*)::int FROM messages WHERE created_at >= CURRENT_DATE) AS messages_today,
        (SELECT COUNT(*)::int FROM comments) AS total_comments;
    `;
    const result = await pool.query(statsQuery);
    res.json(result.rows[0] || { total_messages: 0, messages_today: 0, total_comments: 0 });
  } catch (err) {
    console.error("통계 조회 에러:", err);
    res.status(500).json({ error: "통계 조회 실패" });
  }
});

// ----------------------------------------------------
// 2. [GET /messages] 목록 조회 (검색, 정렬, 무한스크롤)
// ----------------------------------------------------
app.get("/messages", async (req, res) => {
  try {
    const { search = "", sort = "latest", limit = 6, offset = 0 } = req.query;

    let query = `
      SELECT 
        m.id, 
        m.name, 
        m.content, 
        m.theme, 
        m.likes, 
        m.created_at AS "createdAt",
        COALESCE(COUNT(c.id), 0)::int AS "commentCount"
      FROM messages m
      LEFT JOIN comments c ON m.id = c.message_id
      WHERE 1=1
    `;
    const values = [];

    if (search) {
      values.push(`%${search}%`);
      query += ` AND (m.name ILIKE $${values.length} OR m.content ILIKE $${values.length})`;
    }

    query += ` GROUP BY m.id`;

    if (sort === "likes") {
      query += " ORDER BY m.likes DESC, m.id DESC";
    } else {
      query += " ORDER BY m.id DESC";
    }

    values.push(Number(limit));
    query += ` LIMIT $${values.length}`;

    values.push(Number(offset));
    query += ` OFFSET $${values.length}`;

    const result = await pool.query(query, values);
    
    // 각 메시지별 댓글 목록 함께 조회
    const messages = await Promise.all(
      result.rows.map(async (msg) => {
        const commentsResult = await pool.query(
          `SELECT id, name, content, created_at AS "createdAt" 
           FROM comments WHERE message_id = $1 ORDER BY id ASC`,
          [msg.id]
        );
        return { ...msg, comments: commentsResult.rows };
      })
    );

    res.json(messages);
  } catch (err) {
    console.error("목록 조회 에러:", err);
    res.status(500).json({ error: "방명록 조회 실패" });
  }
});

// ----------------------------------------------------
// 3. [POST /messages] 방명록 작성 (비속어 필터 적용)
// ----------------------------------------------------
app.post("/messages", async (req, res) => {
  try {
    const { name, content, theme = "#fef08a" } = req.body;

    if (!name?.trim() || !content?.trim()) {
      return res.status(400).json({ error: "이름과 내용을 모두 입력해주세요." });
    }

    // 비속어 필터링 적용
    const cleanName = filterKoreanBadWords(name);
    const cleanContent = filterKoreanBadWords(content);

    const result = await pool.query(
      `INSERT INTO messages (name, content, theme, likes) 
       VALUES ($1, $2, $3, 0) 
       RETURNING id, name, content, theme, likes, created_at AS "createdAt"`,
      [cleanName, cleanContent, theme]
    );

    const newMessage = {
      ...result.rows[0],
      commentCount: 0,
      comments: []
    };

    res.status(201).json(newMessage);
  } catch (err) {
    console.error("글 작성 에러:", err);
    res.status(500).json({ error: "글 작성 실패" });
  }
});

// ----------------------------------------------------
// 4. [PATCH /messages/:id/like] 좋아요 추가
// ----------------------------------------------------
app.patch("/messages/:id/like", async (req, res) => {
  try {
    const id = Number(req.params.id);

    const result = await pool.query(
      "UPDATE messages SET likes = likes + 1 WHERE id = $1 RETURNING likes",
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "해당 글이 존재하지 않습니다." });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error("좋아요 에러:", err);
    res.status(500).json({ error: "좋아요 반영 실패" });
  }
});

// ----------------------------------------------------
// 5. [DELETE /messages/:id/like] 좋아요 취소
// ----------------------------------------------------
app.delete("/messages/:id/like", async (req, res) => {
  try {
    const id = Number(req.params.id);

    const result = await pool.query(
      "UPDATE messages SET likes = GREATEST(0, likes - 1) WHERE id = $1 RETURNING likes",
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "글을 찾을 수 없습니다." });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error("좋아요 취소 에러:", err);
    res.status(500).json({ error: "좋아요 취소 반영 실패" });
  }
});

// ----------------------------------------------------
// 6. [DELETE /messages/:id] 게시글 삭제 (새로 추가됨)
// ----------------------------------------------------
app.delete("/messages/:id", async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);

    // ID가 숫자가 아닌 경우 (local-, temp- 등 임시 ID 방어 처리)
    if (isNaN(id)) {
      return res.status(400).json({ error: "유효하지 않은 게시글 ID입니다. 새로고침 후 다시 시도해주세요." });
    }

    await client.query("BEGIN"); // 트랜잭션 시작

    // 1. 해당 게시글에 달린 댓글 먼저 삭제
    await client.query("DELETE FROM comments WHERE message_id = $1", [id]);

    // 2. 게시글 삭제
    const result = await client.query(
      "DELETE FROM messages WHERE id = $1 RETURNING id",
      [id]
    );

    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "삭제할 게시글을 찾을 수 없습니다." });
    }

    await client.query("COMMIT"); // 완료 처리
    res.json({ message: "게시글이 삭제되었습니다.", id });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("게시글 삭제 에러:", err);
    res.status(500).json({ error: "게시글 삭제 실패" });
  } finally {
    client.release();
  }
});

// ----------------------------------------------------
// 7. [POST /messages/:id/comments] 댓글 추가 (비속어 필터 적용)
// ----------------------------------------------------
app.post("/messages/:id/comments", async (req, res) => {
  try {
    const messageId = Number(req.params.id);
    const { name, content } = req.body;

    if (!name?.trim() || !content?.trim()) {
      return res.status(400).json({ error: "닉네임과 댓글 내용을 작성해주세요." });
    }

    // 비속어 필터링 적용
    const cleanName = filterKoreanBadWords(name);
    const cleanContent = filterKoreanBadWords(content);

    const result = await pool.query(
      `INSERT INTO comments (message_id, name, content) 
       VALUES ($1, $2, $3) 
       RETURNING id, name, content, created_at AS "createdAt"`,
      [messageId, cleanName, cleanContent]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error("댓글 작성 에러:", err);
    res.status(500).json({ error: "댓글 작성 실패" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`방명록 서버 실행 중: http://localhost:${PORT}`);
});