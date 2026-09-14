import apiHandler from "../../api/events.js";

export async function handler(event) {
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { body = {}; }
  let statusCode = 200;
  let responseBody = "";
  const response = {
    setHeader() {},
    status(code) { statusCode = code; return this; },
    json(payload) { responseBody = JSON.stringify(payload); return this; },
    end() { return this; },
  };
  await apiHandler({ method: event.httpMethod, body }, response);
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    body: responseBody,
  };
}