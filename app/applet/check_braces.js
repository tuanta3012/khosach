const fs = require("fs");
const code = fs.readFileSync("src/services/readerTtsService.ts", "utf8");
let stack = [];
let inString = false;
let stringChar = "";
let inComment = false;
let inLineComment = false;

for (let i = 0; i < code.length; i++) {
  const ch = code[i];
  const next = code[i + 1];
  const line = code.substring(0, i).split("\n").length;
  const col = i - code.lastIndexOf("\n", i - 1);

  if (inLineComment) {
    if (ch === "\n") inLineComment = false;
    continue;
  }
  if (inComment) {
    if (ch === "*" && next === "/") {
      inComment = false;
      i++;
    }
    continue;
  }
  if (inString) {
    if (ch === "\\") {
      i++;
    } else if (ch === stringChar) {
      inString = false;
    }
    continue;
  }

  if (ch === "/" && next === "/") {
    inLineComment = true;
    i++;
    continue;
  }
  if (ch === "/" && next === "*") {
    inComment = true;
    i++;
    continue;
  }
  if (ch === "\"" || ch === "'" || ch === "`") {
    inString = true;
    stringChar = ch;
    continue;
  }

  if (ch === "{") {
    stack.push({ line, col, index: i });
  } else if (ch === "}") {
    if (stack.length === 0) {
      console.log("Extra } at line " + line + ", col " + col);
    } else {
      stack.pop();
    }
  }
}

console.log("Remaining unclosed {:");
stack.forEach(item => {
  const snippet = code.substring(item.index, item.index + 50).replace(/\n/g, " ");
  console.log("Line " + item.line + ", col " + item.col + ": " + snippet);
});
