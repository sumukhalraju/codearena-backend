import { Injectable } from "@nestjs/common";
import { ConfigService } from "./config.service";
import type { Difficulty, Language } from "./domain/rules";
import { log } from "./log";
import { PrismaService } from "./prisma.service";
import { AuthService } from "./auth.service";

const LANGS: Language[] = ["python", "javascript", "c", "cpp"];
const DIFFS: Array<{ id: Difficulty; sampleIn: string; sampleOut: string; hidden: Array<[string, string]> }> = [
  { id: "easy", sampleIn: "3\n", sampleOut: "6\n", hidden: [["1\n", "1\n"], ["4\n", "10\n"], ["10\n", "55\n"]] },
  { id: "medium", sampleIn: "5\n", sampleOut: "15\n", hidden: [["2\n", "3\n"], ["6\n", "21\n"], ["8\n", "36\n"]] },
  { id: "hard", sampleIn: "9\n", sampleOut: "45\n", hidden: [["7\n", "28\n"], ["15\n", "120\n"], ["20\n", "210\n"]] },
];

const PREFIX: Record<Language, string> = { python: "py", javascript: "js", c: "c", cpp: "cpp" };

function correct(language: Language): string {
  if (language === "python") {
    return "n = int(input())\ntotal = 0\nfor i in range(1, n + 1):\n    total += i\nprint(total)\n";
  }
  if (language === "javascript") {
    return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet total = 0;\nfor (let i = 1; i <= n; i++) total += i;\nconsole.log(total);\n';
  }
  if (language === "c") {
    return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  printf("%d\\n", total);\n  return 0;\n}\n';
  }
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  std::cout << total << '\\n';\n  return 0;\n}\n";
}

function syntaxBroken(language: Language): string {
  if (language === "python") return "n = int(input())\ntotal = 0\nfor i in range(1, n + 1)\n    total += i\nprint(total)\n";
  if (language === "javascript") {
    return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10;\nlet total = 0;\nfor (let i = 1; i <= n; i++) total += i;\nconsole.log(total);\n';
  }
  if (language === "c") {
    return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  printf("%d\\n", total)\n  return 0;\n}\n';
  }
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  std::cout << total << '\\n'\n  return 0;\n}\n";
}

function logicBroken(language: Language): string {
  if (language === "python") return "n = int(input())\ntotal = 0\nfor i in range(1, n):\n    total += i\nprint(total)\n";
  if (language === "javascript") {
    return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet total = 0;\nfor (let i = 1; i < n; i++) total += i;\nconsole.log(total);\n';
  }
  if (language === "c") {
    return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 0;\n  for (int i = 1; i < n; i++) total += i;\n  printf("%d\\n", total);\n  return 0;\n}\n';
  }
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 0;\n  for (int i = 1; i < n; i++) total += i;\n  std::cout << total << '\\n';\n  return 0;\n}\n";
}

function fixBroken(language: Language): string {
  if (language === "python") return "n = int(input())\nprint(0)\n";
  if (language === "javascript") return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nconsole.log(0);\n';
  if (language === "c") return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  printf("%d\\n", 0);\n  return 0;\n}\n';
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  std::cout << 0 << '\\n';\n  return 0;\n}\n";
}

const LOGIC_OPTIONS = [
  { id: "a", text: "The loop starts at 0, so an extra zero is added." },
  { id: "b", text: "The loop stops before n, so n itself is never added." },
  { id: "c", text: "The print statement writes a floating-point number." },
  { id: "d", text: "The variable total is used before it exists." },
];

@Injectable()
export class SeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  async run(): Promise<void> {
    await this.auth.bootstrapAdmin();
    if (!this.config.values.SEED_DEMO_PACK) return;
    let created = 0;
    for (const language of LANGS) {
      for (const diff of DIFFS) {
        created += await this.upsertChoice(language, diff, "predict");
        created += await this.upsertChoice(language, diff, "logic");
        created += await this.upsertCode(language, diff, "syntax", syntaxBroken(language));
        created += await this.upsertCode(language, diff, "fix", fixBroken(language));
        created += await this.upsertChoiceBonus(language, diff, "predict");
        created += await this.upsertChoiceBonus(language, diff, "logic");
        created += await this.upsertCodeBonus(language, diff, "syntax", syntaxBrokenBonus(language));
        created += await this.upsertCodeBonus(language, diff, "fix", fixBrokenBonus(language));
      }
    }
    log("info", "demo pack ready", { created });
  }

  private async upsertChoice(language: Language, diff: (typeof DIFFS)[number], roundType: "predict" | "logic"): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}`;
    const existing = await this.prisma.problem.findUnique({ where: { slug } });
    if (existing) return 0;
    const right = diff.sampleOut.trim();
    const options = roundType === "logic"
      ? LOGIC_OPTIONS
      : [
          { id: "a", text: String(Number(right) - 1) },
          { id: "b", text: right },
          { id: "c", text: String(Number(right) + 1) },
          { id: "d", text: "0" },
        ];
    const prompt = roundType === "predict"
      ? `Read one integer n from stdin and print the sum of the integers from 1 through n.\n\nWhat does the program print when the input is ${diff.sampleIn.trim()}?`
      : `This program should print the sum of the integers from 1 through n. It compiles, and the output is wrong.\n\nWhich description matches the bug?`;
    await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: roundType === "predict" ? `Sum 1..n (${diff.id})` : `Off-by-one sum (${diff.id})`,
        promptMd: prompt,
        starterCode: roundType === "predict" ? correct(language) : logicBroken(language),
        explanationMd: roundType === "predict"
          ? `The closed form is n*(n+1)/2. For n=${diff.sampleIn.trim()} the sum is ${right}.`
          : "The loop condition stops before n, so the last term is missing. Include n in the range.",
        options,
        correctOptionId: "b",
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
      },
    });
    return 1;
  }

  private async upsertCode(language: Language, diff: (typeof DIFFS)[number], roundType: "syntax" | "fix", starter: string): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}`;
    const existing = await this.prisma.problem.findUnique({ where: { slug } });
    if (existing) return 0;
    const problem = await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: roundType === "syntax" ? `Sum will not compile (${diff.id})` : `Sum prints zero (${diff.id})`,
        promptMd: roundType === "syntax"
          ? "The program should read n and print the sum from 1 through n. It does not compile. Fix the syntax and keep the behavior."
          : "The program should read n and print the sum from 1 through n. It runs and prints 0. Make it print the sum.",
        starterCode: starter,
        explanationMd: roundType === "syntax"
          ? "Restore the missing punctuation so the loop and the print statement are valid. The sum is n*(n+1)/2."
          : "Replace the hard-coded 0 with a loop that adds every integer from 1 through n.",
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
        referencePassedAt: new Date(),
        tests: {
          create: [
            { visibility: "sample", ordinal: 1, inputText: diff.sampleIn, expectedOutput: diff.sampleOut },
            ...diff.hidden.map(([inputText, expectedOutput], index) => ({
              visibility: "hidden",
              ordinal: index + 1,
              inputText,
              expectedOutput,
            })),
          ],
        },
      },
    });
    void problem;
    return 1;
  }

  private async upsertChoiceBonus(language: Language, diff: (typeof DIFFS)[number], roundType: "predict" | "logic"): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}-bonus`;
    if (await this.prisma.problem.findUnique({ where: { slug } })) return 0;
    const options = roundType === "predict"
      ? (() => {
          const n = Number(diff.sampleIn.trim()) + 1;
          const right = (n * (n + 1)) / 2;
          return [
            { id: "a", text: String(right - 1) },
            { id: "b", text: String(right) },
            { id: "c", text: String(right + 1) },
            { id: "d", text: "0" },
          ];
        })()
      : [
          { id: "a", text: "The loop starts at 0, so an extra zero is added." },
          { id: "b", text: "The loop includes n + 1 and adds one extra value." },
          { id: "c", text: "The print statement writes a floating-point number." },
          { id: "d", text: "The variable total is used before it exists." },
        ];
    const n = Number(diff.sampleIn.trim()) + 1;
    const right = (n * (n + 1)) / 2;
    const problem = await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: roundType === "predict" ? `Next Sum 1..n (${diff.id})` : `Extra Loop Value (${diff.id})`,
        promptMd: roundType === "predict"
          ? `Read one integer n from stdin and print the sum of the integers from 1 through n. What does the program print when the input is ${n}?`
          : "The program should print the sum of the integers from 1 through n. It compiles, and the output is wrong. Which description matches the bug?",
        starterCode: roundType === "predict" ? correct(language) : logicBrokenBonus(language),
        explanationMd: roundType === "predict"
          ? `The sum from 1 through ${n} is ${right}.`
          : "The loop includes n + 1, so it adds one extra value. Stop the loop at n.",
        options,
        correctOptionId: "b",
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
      },
    });
    void problem;
    return 1;
  }

  private async upsertCodeBonus(language: Language, diff: (typeof DIFFS)[number], roundType: "syntax" | "fix", starter: string): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}-bonus`;
    if (await this.prisma.problem.findUnique({ where: { slug } })) return 0;
    await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: roundType === "syntax" ? `Missing Print Delimiter (${diff.id})` : `Sum Starts Too High (${diff.id})`,
        promptMd: roundType === "syntax"
          ? "The program should read n and print the sum from 1 through n. Fix the syntax error and keep the behavior."
          : "The program should read n and print the sum from 1 through n. It runs, but starts the total at 1 and prints one too much. Fix it.",
        starterCode: starter,
        explanationMd: roundType === "syntax"
          ? "Close the print call so the program parses, then preserve the sum calculation."
          : "Start the running total at zero before adding the values from 1 through n.",
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
        referencePassedAt: new Date(),
        tests: {
          create: [
            { visibility: "sample", ordinal: 1, inputText: diff.sampleIn, expectedOutput: diff.sampleOut },
            ...diff.hidden.map(([inputText, expectedOutput], index) => ({ visibility: "hidden", ordinal: index + 1, inputText, expectedOutput })),
          ],
        },
      },
    });
    return 1;
  }
}

function syntaxBrokenBonus(language: Language): string {
  if (language === "python") return "n = int(input())\ntotal = 0\nfor i in range(1, n + 1):\n    total += i\nprint(total\n";
  if (language === "javascript") return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet total = 0;\nfor (let i = 1; i <= n; i++) total += i;\nconsole.log(total;\n';
  if (language === "c") return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  printf("%d\\n", total)\n  return 0;\n}\n';
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 0;\n  for (int i = 1; i <= n; i++) total += i;\n  std::cout << total << '\\n'\n  return 0;\n}\n";
}

function logicBrokenBonus(language: Language): string {
  if (language === "python") return "n = int(input())\ntotal = 0\nfor i in range(1, n + 2):\n    total += i\nprint(total)\n";
  if (language === "javascript") return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet total = 0;\nfor (let i = 1; i <= n + 1; i++) total += i;\nconsole.log(total);\n';
  if (language === "c") return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 0;\n  for (int i = 1; i <= n + 1; i++) total += i;\n  printf("%d\\n", total);\n  return 0;\n}\n';
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 0;\n  for (int i = 1; i <= n + 1; i++) total += i;\n  std::cout << total << '\\n';\n  return 0;\n}\n";
}

function fixBrokenBonus(language: Language): string {
  if (language === "python") return "n = int(input())\ntotal = 1\nfor i in range(1, n + 1):\n    total += i\nprint(total)\n";
  if (language === "javascript") return 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet total = 1;\nfor (let i = 1; i <= n; i++) total += i;\nconsole.log(total);\n';
  if (language === "c") return '#include <stdio.h>\nint main(void) {\n  int n;\n  if (scanf("%d", &n) != 1) return 1;\n  int total = 1;\n  for (int i = 1; i <= n; i++) total += i;\n  printf("%d\\n", total);\n  return 0;\n}\n';
  return "#include <iostream>\nint main() {\n  int n;\n  if (!(std::cin >> n)) return 1;\n  int total = 1;\n  for (int i = 1; i <= n; i++) total += i;\n  std::cout << total << '\\n';\n  return 0;\n}\n";
}

export const DEMO_REFERENCE: Record<Language, string> = {
  python: correct("python"),
  javascript: correct("javascript"),
  c: correct("c"),
  cpp: correct("cpp"),
};
