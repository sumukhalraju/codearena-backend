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

const EXTRA_CHALLENGES = [
  {
    id: "count-even",
    title: "Count even numbers",
    task: "read n followed by n integers and print how many are even.",
    sampleInput: "4\n2 5 8 9\n",
    sampleOutput: "2\n",
    hidden: [["3\n0 1 2\n", "2\n"], ["5\n-3 -2 -1 0 7\n", "2\n"], ["1\n8\n", "1\n"]],
    logicExplanation: "The condition counts odd values instead of even values.",
    fixExplanation: "Count a value when its remainder after division by 2 is zero.",
  },
  {
    id: "maximum",
    title: "Find the largest number",
    task: "read n followed by n integers and print the largest value.",
    sampleInput: "4\n-5 -1 -9 2\n",
    sampleOutput: "2\n",
    hidden: [["3\n-8 -2 -11\n", "-2\n"], ["1\n5\n", "5\n"], ["4\n7 12 3 9\n", "12\n"]],
    logicExplanation: "The comparison keeps the smaller value, so the program finds the minimum.",
    fixExplanation: "Update the saved value only when the new value is larger.",
  },
  {
    id: "factorial",
    title: "Calculate a factorial",
    task: "read n and print n factorial, treating 0 factorial as 1.",
    sampleInput: "5\n",
    sampleOutput: "120\n",
    hidden: [["0\n", "1\n"], ["3\n", "6\n"], ["8\n", "40320\n"]],
    logicExplanation: "The loop stops before n, so it never multiplies by the final factor.",
    fixExplanation: "Include n in the multiplication loop; the initial value of 1 handles n = 0.",
  },
  {
    id: "digit-sum",
    title: "Sum the digits",
    task: "read a non-negative integer and print the sum of its decimal digits.",
    sampleInput: "234\n",
    sampleOutput: "9\n",
    hidden: [["0\n", "0\n"], ["9071\n", "17\n"], ["9999\n", "36\n"]],
    logicExplanation: "The program adds the quotient instead of the last digit's remainder.",
    fixExplanation: "Add n modulo 10, then remove its last digit with integer division by 10.",
  },
] as const;

type ExtraChallenge = (typeof EXTRA_CHALLENGES)[number];
type ExtraChallengeId = ExtraChallenge["id"];

function extraCorrect(language: Language, id: ExtraChallengeId): string {
  const programs: Record<ExtraChallengeId, Record<Language, string>> = {
    "count-even": {
      python: "n = int(input())\nvalues = list(map(int, input().split()))\nresult = sum(1 for value in values if value % 2 == 0)\nprint(result)\n",
      javascript: 'const fs = require("fs");\nconst data = fs.readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);\nconst n = data[0];\nconst values = data.slice(1, n + 1);\nconst result = values.filter(value => value % 2 === 0).length;\nconsole.log(result);\n',
      c: '#include <stdio.h>\nint main(void) {\n  int n, value, result = 0;\n  if (scanf("%d", &n) != 1) return 1;\n  for (int i = 0; i < n; i++) {\n    if (scanf("%d", &value) != 1) return 1;\n    if (value % 2 == 0) result++;\n  }\n  printf("%d\\n", result);\n  return 0;\n}\n',
      cpp: "#include <iostream>\nint main() {\n  int n, value, result = 0;\n  if (!(std::cin >> n)) return 1;\n  for (int i = 0; i < n; i++) {\n    if (!(std::cin >> value)) return 1;\n    if (value % 2 == 0) result++;\n  }\n  std::cout << result << '\\n';\n  return 0;\n}\n",
    },
    maximum: {
      python: "n = int(input())\nvalues = list(map(int, input().split()))\nresult = max(values)\nprint(result)\n",
      javascript: 'const fs = require("fs");\nconst data = fs.readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);\nconst n = data[0];\nconst values = data.slice(1, n + 1);\nconst result = Math.max(...values);\nconsole.log(result);\n',
      c: '#include <stdio.h>\nint main(void) {\n  int n, value, result;\n  if (scanf("%d", &n) != 1 || scanf("%d", &result) != 1) return 1;\n  for (int i = 1; i < n; i++) {\n    if (scanf("%d", &value) != 1) return 1;\n    if (value > result) result = value;\n  }\n  printf("%d\\n", result);\n  return 0;\n}\n',
      cpp: "#include <iostream>\nint main() {\n  int n, value, result;\n  if (!(std::cin >> n >> result)) return 1;\n  for (int i = 1; i < n; i++) {\n    if (!(std::cin >> value)) return 1;\n    if (value > result) result = value;\n  }\n  std::cout << result << '\\n';\n  return 0;\n}\n",
    },
    factorial: {
      python: "n = int(input())\nresult = 1\nfor value in range(2, n + 1):\n    result *= value\nprint(result)\n",
      javascript: 'const fs = require("fs");\nconst n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet result = 1;\nfor (let value = 2; value <= n; value++) result *= value;\nconsole.log(result);\n',
      c: '#include <stdio.h>\nint main(void) {\n  int n;\n  long long result = 1;\n  if (scanf("%d", &n) != 1) return 1;\n  for (int value = 2; value <= n; value++) result *= value;\n  printf("%lld\\n", result);\n  return 0;\n}\n',
      cpp: "#include <iostream>\nint main() {\n  int n;\n  long long result = 1;\n  if (!(std::cin >> n)) return 1;\n  for (int value = 2; value <= n; value++) result *= value;\n  std::cout << result << '\\n';\n  return 0;\n}\n",
    },
    "digit-sum": {
      python: "n = int(input())\nresult = 0\nwhile n > 0:\n    result += n % 10\n    n //= 10\nprint(result)\n",
      javascript: 'const fs = require("fs");\nlet n = parseInt(fs.readFileSync(0, "utf8").trim(), 10);\nlet result = 0;\nwhile (n > 0) {\n  result += n % 10;\n  n = Math.floor(n / 10);\n}\nconsole.log(result);\n',
      c: '#include <stdio.h>\nint main(void) {\n  int n, result = 0;\n  if (scanf("%d", &n) != 1) return 1;\n  while (n > 0) {\n    result += n % 10;\n    n /= 10;\n  }\n  printf("%d\\n", result);\n  return 0;\n}\n',
      cpp: "#include <iostream>\nint main() {\n  int n, result = 0;\n  if (!(std::cin >> n)) return 1;\n  while (n > 0) {\n    result += n % 10;\n    n /= 10;\n  }\n  std::cout << result << '\\n';\n  return 0;\n}\n",
    },
  };
  return programs[id][language];
}

function extraFixStarter(language: Language, id: ExtraChallengeId): string {
  const source = extraCorrect(language, id);
  const replacements: Record<ExtraChallengeId, Partial<Record<Language, [string, string]>>> = {
    "count-even": {
      python: ["value % 2 == 0", "value % 2 != 0"],
      javascript: ["value % 2 === 0", "value % 2 !== 0"],
      c: ["value % 2 == 0", "value % 2 != 0"],
      cpp: ["value % 2 == 0", "value % 2 != 0"],
    },
    maximum: {
      python: ["max(values)", "min(values)"],
      javascript: ["Math.max(...values)", "Math.min(...values)"],
      c: ["value > result", "value < result"],
      cpp: ["value > result", "value < result"],
    },
    factorial: {
      python: ["range(2, n + 1)", "range(2, n)"],
      javascript: ["value <= n", "value < n"],
      c: ["value <= n", "value < n"],
      cpp: ["value <= n", "value < n"],
    },
    "digit-sum": {
      python: ["n % 10", "n // 10"],
      javascript: ["n % 10", "Math.floor(n / 10)"],
      c: ["n % 10", "n / 10"],
      cpp: ["n % 10", "n / 10"],
    },
  };
  const replacement = replacements[id][language];
  if (!replacement) throw new Error(`No starter variant for ${id} in ${language}.`);
  const broken = source.replace(replacement[0], replacement[1]);
  if (broken === source) throw new Error(`Could not create the ${id} starter in ${language}.`);
  return broken;
}

function extraSyntaxStarter(language: Language, id: ExtraChallengeId): string {
  const source = extraCorrect(language, id);
  const cFormat = id === "factorial" ? "%lld" : "%d";
  const printLines: Record<Language, [string, string]> = {
    python: ["print(result)\n", "print(result\n"],
    javascript: ["console.log(result);\n", "console.log(result;\n"],
    c: [`printf("${cFormat}\\n", result);\n`, `printf("${cFormat}\\n", result;\n`],
    cpp: ["std::cout << result << '\\n';\n", "std::cout << result << '\\n'\n"],
  };
  const [validLine, brokenLine] = printLines[language];
  const broken = source.replace(validLine, brokenLine);
  if (broken === source) throw new Error(`Could not create the ${id} syntax starter in ${language}.`);
  return broken;
}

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
        for (const extra of EXTRA_CHALLENGES) {
          created += await this.upsertExtraChoice(language, diff, "predict", extra);
          created += await this.upsertExtraChoice(language, diff, "logic", extra);
          created += await this.upsertExtraCode(language, diff, "syntax", extra);
          created += await this.upsertExtraCode(language, diff, "fix", extra);
        }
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

  private async upsertExtraChoice(
    language: Language,
    diff: (typeof DIFFS)[number],
    roundType: "predict" | "logic",
    extra: ExtraChallenge,
  ): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}-${extra.id}`;
    if (await this.prisma.problem.findUnique({ where: { slug } })) return 0;
    const right = Number(extra.sampleOutput.trim());
    const options = roundType === "predict"
      ? [
          { id: "a", text: String(right - 1) },
          { id: "b", text: String(right) },
          { id: "c", text: String(right + 1) },
          { id: "d", text: "0" },
        ]
      : [
          { id: "a", text: "The program reads the input values in the wrong order." },
          { id: "b", text: extra.logicExplanation },
          { id: "c", text: "The output statement changes the value before printing it." },
          { id: "d", text: "The program skips its first input value." },
        ];
    await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: `${extra.title} (${diff.id})`,
        promptMd: roundType === "predict"
          ? `${extra.task}\n\nWhat does the program print for this input?\n\n\`\`\`\n${extra.sampleInput.trim()}\n\`\`\``
          : `The program should ${extra.task} It compiles, but returns the wrong answer. Which description identifies the bug?`,
        starterCode: roundType === "predict" ? extraCorrect(language, extra.id) : extraFixStarter(language, extra.id),
        explanationMd: roundType === "predict"
          ? `For the given input, the correct output is ${extra.sampleOutput.trim()}.`
          : extra.logicExplanation,
        options,
        correctOptionId: "b",
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
      },
    });
    return 1;
  }

  private async upsertExtraCode(
    language: Language,
    diff: (typeof DIFFS)[number],
    roundType: "syntax" | "fix",
    extra: ExtraChallenge,
  ): Promise<number> {
    const slug = `${PREFIX[language]}-${roundType}-${diff.id}-${extra.id}`;
    if (await this.prisma.problem.findUnique({ where: { slug } })) return 0;
    await this.prisma.problem.create({
      data: {
        slug,
        language,
        difficulty: diff.id,
        roundType,
        title: `${extra.title} (${diff.id})`,
        promptMd: `The program should ${extra.task} ${roundType === "syntax" ? "It does not compile. Fix the syntax error and keep the behavior." : "It compiles but returns the wrong answer. Fix the logic."}`,
        starterCode: roundType === "syntax" ? extraSyntaxStarter(language, extra.id) : extraFixStarter(language, extra.id),
        explanationMd: roundType === "syntax"
          ? "Fix the malformed output statement and preserve the program's algorithm."
          : extra.fixExplanation,
        timeLimitMs: 2000,
        memoryLimitKb: 131072,
        isPublished: true,
        referencePassedAt: new Date(),
        tests: {
          create: [
            { visibility: "sample", ordinal: 1, inputText: extra.sampleInput, expectedOutput: extra.sampleOutput },
            ...extra.hidden.map(([inputText, expectedOutput], index) => ({
              visibility: "hidden",
              ordinal: index + 1,
              inputText,
              expectedOutput,
            })),
          ],
        },
      },
    });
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
