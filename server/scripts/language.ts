import { yieldToEventLoop } from "../utils/utilsHelper";

/**
 * Liquidity script language. The same engine runs execution scripts (`execute.ts`) and discovery
 * scripts (`discover.ts`). A script is parsed once into a statement tree and then interpreted;
 * no `eval` is involved, scripts can only reach their own variables and the registered functions.
 *
 *   name = expression                assign a variable (variables are kept per symbol, the old `@name` prefix is still accepted)
 *   name[index] = expression         assign an indexed variable
 *   @@name = expression              assign only when the variable has no value yet
 *   var name = expression            assign a local variable that only lives while the current function runs
 *   command(args...)                 run a command, a user function or a function
 *   function name(a, b) ... end function   declare a function; `init` and `main` are special and take no parameters
 *   return [expression]              leave the current function, optionally with a value
 *   if (cond) ... else if (cond) ... else ... end      (`end if` is accepted too)
 *   while (cond) ... end while       `break` and `continue` are allowed inside
 *
 * Statements are separated by new lines or `;`, a `//` starts a comment. Expressions support
 * numbers, "strings", true / false / null, variables, function calls, Math.*, + - * / %,
 * == != < <= > >=, && || !, the ternary ?: and parentheses. Function parameters and `var`
 * variables are local; every other variable is shared by the whole script.
 */

export type ScriptValue = number | string | boolean | null;
export type ScriptVariables = { [key: string]: ScriptValue };
export type ScriptFunction = (args: ScriptValue[]) => Promise<ScriptValue> | ScriptValue;
export type ScriptFunctionTable = { [name: string]: ScriptFunction };

// guards against runaway loops and recursion in user scripts
export const MAX_LOOP_ITERATIONS = 10000;
const MAX_CALL_DEPTH = 32;

const NULL_WORD = "null";

/** bare words that evaluate to themselves, e.g. `execute_order(symbol, buy, limit, ...)` or `add_log("...", warning)` */
const ENUM_WORDS = new Set(['buy', 'sell', 'both', 'debug', 'info', 'warning', 'error', 'market', 'limit', 'stop', 'take_profit', 'stop_market',
                            'take_profit_market', 'trailing_stop_market', 'spot', 'futures', 'm1', 'm5', 'm15', 'm30', 'h1', 'h2', 'h4', 'h6', 'h12', 'd1']);

const KEYWORDS = new Set(["if", "else", "elseif", "elif", "while", "function", "var", "return", "break", "continue", "end", "endif", "endwhile", "endfunction"]);
const BLOCK_TERMINATORS = new Set(["end", "endif", "endwhile", "endfunction", "else", "elseif", "elif"]);

export class ScriptError extends Error {
  line?: number;

  constructor(message: string, line?: number) {
    super(message);
    this.line = line;
  }
}

/** Converts anything thrown while running a script into a ScriptError that knows its line. */
export const toScriptError = (error: unknown, line?: number): ScriptError => {
  if (error instanceof ScriptError) {
    if (error.line == null)
      error.line = line;

    return error;
  }

  var message: string;
  if (typeof error == "string")
    message = error;
  else if (error instanceof Error)
    message = error.message;
  else if (error != null && typeof error == "object" && "error" in error)
    message = String((error as { error: unknown }).error);
  else
    message = String(error);

  return new ScriptError(message, line);
}

export const describeScriptError = (error: ScriptError, program?: ScriptProgram) => {
  if (error.line == null)
    return error.message;

  const source = program?.lines[error.line - 1]?.trim();
  return `${error.message} (line ${error.line}${source ? `: ${source}` : ""})`;
}

// ---------------------------------------------------------------------------------------------
// values
// ---------------------------------------------------------------------------------------------

export const isEmptyValue = (value: ScriptValue) =>
  value == null || value === "" || (typeof value == "string" && value.toLowerCase() == NULL_WORD);

export const toText = (value: ScriptValue) => value == null ? "" : String(value);

export const toNumber = (value: ScriptValue): number => {
  const number = typeof value == "number" ? value : typeof value == "boolean" ? (value ? 1 : 0) : Number(value);

  if (Number.isNaN(number))
    throw new ScriptError(`'${value}' is not a number`);

  return number;
}

/** Truthiness used by conditions and flags: the strings "false", "0", "null" and "" are false. */
export const toBoolean = (value: ScriptValue): boolean => {
  if (typeof value == "string") {
    const text = value.trim().toLowerCase();
    return text != "" && text != "false" && text != "0" && text != NULL_WORD;
  }

  return !!value;
}

/** Turns a value set through the API (always text in the UI) into the value a script would produce. */
export const normalizeScriptValue = (value: unknown): ScriptValue => {
  if (value == null)
    return null;

  if (typeof value == "number" || typeof value == "boolean")
    return value;

  const text = String(value).trim();
  if (text.length >= 2 && text.startsWith("\"") && text.endsWith("\""))
    return text.substring(1, text.length - 1);

  if (text == "true" || text == "false")
    return text == "true";

  if (text != "" && !Number.isNaN(Number(text)))
    return Number(text);

  return text;
}

// argument helpers shared by script functions and commands: "" and null count as a missing argument
export const hasArgument = (args: ScriptValue[], index: number) => args.length > index && !isEmptyValue(args[index]);

export const textArgument = (args: ScriptValue[], index: number, defaultValue: string = "") =>
  hasArgument(args, index) ? toText(args[index]) : defaultValue;

export const numberArgument = (args: ScriptValue[], index: number, defaultValue?: number): number => {
  if (hasArgument(args, index))
    return toNumber(args[index]);

  if (defaultValue === undefined)
    throw new ScriptError(`parameter ${index + 1} is required`);

  return defaultValue;
}

export const flagArgument = (args: ScriptValue[], index: number, defaultValue: boolean = true) =>
  hasArgument(args, index) ? toBoolean(args[index]) : defaultValue;

// ---------------------------------------------------------------------------------------------
// tokenizer
// ---------------------------------------------------------------------------------------------

enum TokenType { Number, String, Identifier, Symbol, Separator, End }

type Token = { type: TokenType, value: string, line: number };

const SYMBOLS_3 = ["===", "!=="];
const SYMBOLS_2 = ["&&", "||", "==", "!=", "<=", ">="];
const SYMBOLS_1 = "+-*/%<>!?:=()[],@";

const ESCAPES: { [key: string]: string } = { n: "\n", t: "\t", r: "\r" };

const isDigit = (c: string) => c >= "0" && c <= "9";
const isIdentifierStart = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c == "_";
const isIdentifierChar = (c: string) => isIdentifierStart(c) || isDigit(c);

export const tokenize = (source: string): Token[] => {
  const tokens: Token[] = [];
  var line = 1;
  var i = 0;

  const push = (type: TokenType, value: string) => tokens.push({ type, value, line });

  while (i < source.length) {
    const c = source[i];

    if (c == "\n" || c == ";") {
      push(TokenType.Separator, c);
      if (c == "\n")
        line++;

      i++;
      continue;
    }

    if (c == " " || c == "\t" || c == "\r") {
      i++;
      continue;
    }

    // comment up to the end of the line
    if (c == "/" && source[i + 1] == "/") {
      while (i < source.length && source[i] != "\n")
        i++;

      continue;
    }

    if (c == "\"" || c == "'") {
      var text = "";
      var j = i + 1;

      while (j < source.length && source[j] != c && source[j] != "\n") {
        if (source[j] == "\\" && j + 1 < source.length) {
          text += ESCAPES[source[j + 1]] ?? source[j + 1];
          j += 2;
        } else {
          text += source[j++];
        }
      }

      if (source[j] != c)
        throw new ScriptError("unterminated string", line);

      push(TokenType.String, text);
      i = j + 1;
      continue;
    }

    if (isDigit(c) || (c == "." && isDigit(source[i + 1]))) {
      var j = i;
      while (isDigit(source[j]))
        j++;

      if (source[j] == ".") {
        j++;
        while (isDigit(source[j]))
          j++;
      }

      if ((source[j] == "e" || source[j] == "E") && (isDigit(source[j + 1]) || ((source[j + 1] == "+" || source[j + 1] == "-") && isDigit(source[j + 2])))) {
        j += 2;
        while (isDigit(source[j]))
          j++;
      }

      push(TokenType.Number, source.substring(i, j));
      i = j;
      continue;
    }

    if (isIdentifierStart(c)) {
      var j = i + 1;
      // `Math.floor` is read as a single name
      while (j < source.length && (isIdentifierChar(source[j]) || (source[j] == "." && isIdentifierStart(source[j + 1]))))
        j++;

      push(TokenType.Identifier, source.substring(i, j));
      i = j;
      continue;
    }

    const three = source.substring(i, i + 3);
    if (SYMBOLS_3.includes(three)) {
      push(TokenType.Symbol, three.substring(0, 2));
      i += 3;
      continue;
    }

    const two = source.substring(i, i + 2);
    if (SYMBOLS_2.includes(two)) {
      push(TokenType.Symbol, two);
      i += 2;
      continue;
    }

    if (SYMBOLS_1.includes(c)) {
      push(TokenType.Symbol, c);
      i++;
      continue;
    }

    throw new ScriptError(`unexpected character '${c}'`, line);
  }

  push(TokenType.End, "");
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// syntax tree
// ---------------------------------------------------------------------------------------------

export type Expression =
  | { kind: "literal", value: ScriptValue }
  | { kind: "identifier", name: string }
  | { kind: "index", name: string, index: Expression }
  | { kind: "call", name: string, args: Expression[] }
  | { kind: "unary", operator: string, operand: Expression }
  | { kind: "binary", operator: string, left: Expression, right: Expression }
  | { kind: "logical", operator: string, left: Expression, right: Expression }
  | { kind: "conditional", test: Expression, consequent: Expression, alternate: Expression };

export type Statement = { line: number } & (
  | { kind: "assign", name: string, index?: Expression, initialOnly: boolean, local: boolean, value: Expression }
  | { kind: "expression", expression: Expression }
  | { kind: "if", branches: { condition: Expression, body: Statement[] }[], elseBody?: Statement[] }
  | { kind: "while", condition: Expression, body: Statement[] }
  | { kind: "return", value?: Expression }
  | { kind: "break" }
  | { kind: "continue" });

export type UserFunction = { name: string, parameters: string[], body: Statement[], line: number };
export type UserFunctionTable = { [name: string]: UserFunction };

export type ScriptProgram = {
  /** statements outside of any function */
  body: Statement[],
  functions: UserFunctionTable,
  /** source lines, used for error messages */
  lines: string[],
};

// ---------------------------------------------------------------------------------------------
// parser
// ---------------------------------------------------------------------------------------------

type AssignmentTarget = { name: string, index?: Expression };

class Parser {
  private index = 0;
  private loopDepth = 0;

  constructor(private readonly tokens: Token[]) { }

  private get token() {
    return this.tokens[this.index];
  }

  private next() {
    return this.tokens[this.index++];
  }

  private isSymbol(value: string) {
    return this.token.type == TokenType.Symbol && this.token.value == value;
  }

  private isKeyword(...values: string[]) {
    return this.token.type == TokenType.Identifier && values.includes(this.token.value);
  }

  private describe(token: Token) {
    switch (token.type) {
      case TokenType.End: return "end of script";
      case TokenType.Separator: return "end of line";
      case TokenType.String: return `"${token.value}"`;
      default: return `'${token.value}'`;
    }
  }

  private error(message: string, token: Token = this.token) {
    return new ScriptError(message, token.line);
  }

  private expectSymbol(value: string) {
    if (!this.isSymbol(value))
      throw this.error(`expected '${value}' but found ${this.describe(this.token)}`);

    return this.next();
  }

  private expectIdentifier(what: string) {
    if (this.token.type != TokenType.Identifier)
      throw this.error(`expected ${what} but found ${this.describe(this.token)}`);

    return this.next();
  }

  private skipSeparators() {
    while (this.token.type == TokenType.Separator)
      this.index++;
  }

  private endStatement() {
    if (this.token.type == TokenType.End)
      return;

    if (this.token.type != TokenType.Separator)
      throw this.error(`unexpected ${this.describe(this.token)}`);

    this.skipSeparators();
  }

  parseProgram(lines: string[]): ScriptProgram {
    const body: Statement[] = [];
    const functions: UserFunctionTable = {};

    this.skipSeparators();

    while (this.token.type != TokenType.End) {
      if (this.isKeyword("function")) {
        const declaration = this.parseFunction();

        if (functions[declaration.name])
          throw this.error(`function '${declaration.name}' is declared twice`, { ...this.token, line: declaration.line });

        functions[declaration.name] = declaration;
      } else {
        body.push(this.parseStatement());
      }

      this.skipSeparators();
    }

    return { body, functions, lines };
  }

  /** Parses `function name(a, b) ... end function`; the parameter list is optional. */
  private parseFunction(): UserFunction {
    const line = this.next().line;
    const nameToken = this.expectIdentifier("function name");
    const name = nameToken.value;

    if (KEYWORDS.has(name) || name.includes("."))
      throw this.error(`'${name}' cannot be used as a function name`, nameToken);

    const parameters: string[] = [];

    if (this.isSymbol("(")) {
      this.next();

      while (!this.isSymbol(")")) {
        const parameter = this.expectIdentifier("parameter name");

        if (KEYWORDS.has(parameter.value) || parameter.value.includes(".") || parameters.includes(parameter.value))
          throw this.error(`invalid parameter name '${parameter.value}'`, parameter);

        parameters.push(parameter.value);

        if (!this.isSymbol(","))
          break;

        this.next();
      }

      this.expectSymbol(")");
    }

    this.endStatement();

    // `break` and `continue` never cross a function boundary
    const loopDepth = this.loopDepth;
    this.loopDepth = 0;
    const body = this.parseBlock();
    this.loopDepth = loopDepth;

    this.consumeEnd("function");

    return { name, parameters, body, line };
  }

  /** Parses an expression that must use up the whole input. */
  parseSingleExpression(): Expression {
    this.skipSeparators();
    const expression = this.parseExpression();
    this.skipSeparators();

    if (this.token.type != TokenType.End)
      throw this.error(`unexpected ${this.describe(this.token)}`);

    return expression;
  }

  private parseBlock(): Statement[] {
    const statements: Statement[] = [];
    this.skipSeparators();

    while (this.token.type != TokenType.End && !(this.token.type == TokenType.Identifier && BLOCK_TERMINATORS.has(this.token.value))) {
      statements.push(this.parseStatement());
      this.skipSeparators();
    }

    return statements;
  }

  /** Accepts `end`, `end <kind>` and `end<kind>`; a different kind is reported as an error. */
  private consumeEnd(kind: "if" | "while" | "function") {
    const token = this.token;
    var closed: string = null;

    if (this.isKeyword("end")) {
      this.next();

      if (this.isKeyword("if", "while", "function"))
        closed = this.next().value;
    } else if (this.isKeyword("endif", "endwhile", "endfunction")) {
      closed = this.next().value.substring(3);
    } else {
      throw this.error(`expected 'end ${kind}' but found ${this.describe(token)}`, token);
    }

    if (closed != null && closed != kind)
      throw this.error(`expected 'end ${kind}' but found 'end ${closed}'`, token);

    this.endStatement();
  }

  private parseStatement(): Statement {
    const token = this.token;
    const line = token.line;

    // `@name = ...` and `@@name = ...`: the prefix is optional, a double prefix assigns the initial value only
    if (this.isSymbol("@")) {
      this.next();

      const initialOnly = this.isSymbol("@");
      if (initialOnly)
        this.next();

      return this.parseAssignment(line, this.parseTarget(), initialOnly, false);
    }

    if (token.type == TokenType.Identifier) {
      switch (token.value) {
        case "if":
          return this.parseIf();
        case "while":
          return this.parseWhile();
        case "var":
          this.next();
          return this.parseAssignment(line, this.parseTarget(), false, true);
        case "return": {
          this.next();
          const value = this.token.type == TokenType.Separator || this.token.type == TokenType.End ? undefined : this.parseExpression();
          this.endStatement();
          return { kind: "return", line, value };
        }
        case "break":
        case "continue":
          if (this.loopDepth == 0)
            throw this.error(`'${token.value}' is only allowed inside a while loop`);

          this.next();
          this.endStatement();
          return { kind: token.value, line };
        case "function":
          throw this.error("a function cannot be declared inside a block");
        case "else": case "elseif": case "elif":
          throw this.error(`'${token.value}' without a matching 'if'`);
        case "end": case "endif": case "endwhile": case "endfunction":
          throw this.error(`'${token.value}' without a matching block`);
      }
    }

    const expression = this.parseExpression();

    // `name = value` without the `@` prefix
    if (this.isSymbol("=")) {
      if (expression.kind != "identifier" && expression.kind != "index")
        throw this.error("the left side of '=' must be a variable name");

      return this.parseAssignment(line, this.toTarget(expression), false, false);
    }

    this.endStatement();

    return { kind: "expression", line, expression };
  }

  /** Parses the `name` or `name[index]` after `@` or `var`. */
  private parseTarget(): AssignmentTarget {
    const token = this.expectIdentifier("variable name");
    var index: Expression;

    if (this.isSymbol("[")) {
      this.next();
      index = this.parseExpression();
      this.expectSymbol("]");
    }

    return this.checkTarget(token.value, index, token);
  }

  private toTarget(expression: Expression): AssignmentTarget {
    if (expression.kind != "identifier" && expression.kind != "index")
      throw this.error("the left side of '=' must be a variable name");

    return this.checkTarget(expression.name, expression.kind == "index" ? expression.index : undefined);
  }

  private checkTarget(name: string, index: Expression, token?: Token): AssignmentTarget {
    if (KEYWORDS.has(name) || name == "true" || name == "false" || name == NULL_WORD || name.includes("."))
      throw this.error(`cannot assign to '${name}'`, token);

    return { name, index };
  }

  private parseAssignment(line: number, target: AssignmentTarget, initialOnly: boolean, local: boolean): Statement {
    this.expectSymbol("=");
    const value = this.parseExpression();
    this.endStatement();

    return { kind: "assign", line, name: target.name, index: target.index, initialOnly, local, value };
  }

  private parseIf(): Statement {
    const line = this.next().line;
    const condition = this.parseExpression();
    this.endStatement();

    const branches = [{ condition, body: this.parseBlock() }];
    var elseBody: Statement[];

    while (true) {
      const elseIf = this.isKeyword("elseif", "elif") ||
        (this.isKeyword("else") && this.tokens[this.index + 1].type == TokenType.Identifier && this.tokens[this.index + 1].value == "if");

      if (elseIf) {
        if (this.isKeyword("else"))
          this.next();

        this.next();
        const condition = this.parseExpression();
        this.endStatement();

        branches.push({ condition, body: this.parseBlock() });
        continue;
      }

      if (this.isKeyword("else")) {
        this.next();
        this.endStatement();
        elseBody = this.parseBlock();
      }

      break;
    }

    this.consumeEnd("if");

    return { kind: "if", line, branches, elseBody };
  }

  private parseWhile(): Statement {
    const line = this.next().line;
    const condition = this.parseExpression();
    this.endStatement();

    this.loopDepth++;
    const body = this.parseBlock();
    this.loopDepth--;

    this.consumeEnd("while");

    return { kind: "while", line, condition, body };
  }

  // expressions, lowest precedence first
  private parseExpression(): Expression {
    const test = this.parseOr();

    if (!this.isSymbol("?"))
      return test;

    this.next();
    const consequent = this.parseExpression();
    this.expectSymbol(":");
    const alternate = this.parseExpression();

    return { kind: "conditional", test, consequent, alternate };
  }

  private parseOr(): Expression {
    var left = this.parseAnd();

    while (this.isSymbol("||")) {
      this.next();
      left = { kind: "logical", operator: "||", left, right: this.parseAnd() };
    }

    return left;
  }

  private parseAnd(): Expression {
    var left = this.parseBinary(0);

    while (this.isSymbol("&&")) {
      this.next();
      left = { kind: "logical", operator: "&&", left, right: this.parseBinary(0) };
    }

    return left;
  }

  private static readonly BINARY_LEVELS = [["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];

  private parseBinary(level: number): Expression {
    if (level >= Parser.BINARY_LEVELS.length)
      return this.parseUnary();

    var left = this.parseBinary(level + 1);

    while (this.token.type == TokenType.Symbol && Parser.BINARY_LEVELS[level].includes(this.token.value)) {
      const operator = this.next().value;
      left = { kind: "binary", operator, left, right: this.parseBinary(level + 1) };
    }

    return left;
  }

  private parseUnary(): Expression {
    if (this.isSymbol("-") || this.isSymbol("!") || this.isSymbol("+")) {
      const operator = this.next().value;
      return { kind: "unary", operator, operand: this.parseUnary() };
    }

    return this.parsePrimary();
  }

  private parsePrimary(): Expression {
    const token = this.token;

    switch (token.type) {
      case TokenType.Number:
        this.next();
        return { kind: "literal", value: Number(token.value) };

      case TokenType.String:
        this.next();
        return { kind: "literal", value: token.value };

      case TokenType.Symbol:
        if (token.value == "(") {
          this.next();
          const expression = this.parseExpression();
          this.expectSymbol(")");
          return expression;
        }
        break;

      case TokenType.Identifier: {
        if (KEYWORDS.has(token.value))
          throw this.error(`unexpected keyword '${token.value}'`);

        const name = this.next().value;

        if (name == "true" || name == "false")
          return { kind: "literal", value: name == "true" };

        if (name == NULL_WORD)
          return { kind: "literal", value: null };

        if (this.isSymbol("("))
          return { kind: "call", name, args: this.parseArguments() };

        if (this.isSymbol("[")) {
          this.next();
          const index = this.parseExpression();
          this.expectSymbol("]");
          return { kind: "index", name, index };
        }

        return { kind: "identifier", name };
      }
    }

    throw this.error(`unexpected ${this.describe(token)}`);
  }

  /** Parses `(a, b, ...)`; an omitted argument such as `f(a,,b)` becomes null. */
  private parseArguments(): Expression[] {
    this.expectSymbol("(");
    const args: Expression[] = [];

    if (!this.isSymbol(")")) {
      while (true) {
        args.push(this.isSymbol(",") || this.isSymbol(")") ? { kind: "literal", value: null } : this.parseExpression());

        if (!this.isSymbol(","))
          break;

        this.next();
      }
    }

    this.expectSymbol(")");
    return args;
  }
}

export const parseScript = (source: string): ScriptProgram =>
  new Parser(tokenize(source)).parseProgram(source.split("\n"));

export const parseExpression = (source: string): Expression =>
  new Parser(tokenize(source)).parseSingleExpression();

// ---------------------------------------------------------------------------------------------
// evaluation
// ---------------------------------------------------------------------------------------------

export type EvaluationContext = {
  symbol: string,
  variables: ScriptVariables,
  functions: ScriptFunctionTable,
};

const MATH_FUNCTIONS: { [name: string]: (...values: number[]) => number } = {};
const MATH_CONSTANTS: { [name: string]: number } = {};

for (const name of Object.getOwnPropertyNames(Math)) {
  const member = Math[name];

  if (typeof member == "function")
    MATH_FUNCTIONS[name] = member;
  else if (typeof member == "number")
    MATH_CONSTANTS[name] = member;
}

const MATH_PREFIX = "Math.";

export const variableKey = (symbol: string, name: string, index?: ScriptValue) =>
  index === undefined ? `${symbol}_${name}` : `${symbol}_${name}[${toText(index)}]`;

const localKey = (name: string, index?: ScriptValue) => index === undefined ? name : `${name}[${toText(index)}]`;

const readVariable = (context: ExecutionContext, name: string, index?: ScriptValue): ScriptValue => {
  // function parameters and `var` variables hide script variables of the same name
  if (context.locals != null) {
    const local = localKey(name, index);

    if (local in context.locals)
      return context.locals[local];
  }

  const key = variableKey(context.symbol, name, index);

  if (key in context.variables)
    return context.variables[key];

  if (index === undefined) {
    if (ENUM_WORDS.has(name.toLowerCase()))
      return name;

    if (name.startsWith(MATH_PREFIX) && name.substring(MATH_PREFIX.length) in MATH_CONSTANTS)
      return MATH_CONSTANTS[name.substring(MATH_PREFIX.length)];
  }

  throw new ScriptError(`unknown variable '${index === undefined ? name : `${name}[${toText(index)}]`}'`);
}

const callFunction = async (context: ExecutionContext, name: string, args: ScriptValue[]): Promise<ScriptValue> => {
  const userFunction = context.userFunctions[name];
  if (userFunction)
    return callUserFunction(context, userFunction, args);

  if (name.startsWith(MATH_PREFIX)) {
    const mathFunction = MATH_FUNCTIONS[name.substring(MATH_PREFIX.length)];
    if (!mathFunction)
      throw new ScriptError(`unknown function '${name}'`);

    return mathFunction(...args.map(toNumber));
  }

  const scriptFunction = context.functions[name];
  if (!scriptFunction)
    throw new ScriptError(`unknown function '${name}'`);

  const value = await scriptFunction(args);
  return value === undefined ? null : value;
}

const binaryOperation = (operator: string, left: ScriptValue, right: ScriptValue): ScriptValue => {
  const l = left as any, r = right as any;

  switch (operator) {
    case "+": return l + r;
    case "-": return l - r;
    case "*": return l * r;
    case "/": return l / r;
    case "%": return l % r;
    case "==": return l == r;
    case "!=": return l != r;
    case "<": return l < r;
    case "<=": return l <= r;
    case ">": return l > r;
    case ">=": return l >= r;
  }

  throw new ScriptError(`unknown operator '${operator}'`);
}

/** Arguments are evaluated one after another so that script functions never hit the exchange in parallel. */
export const evaluateArguments = async (expressions: Expression[], context: ExecutionContext): Promise<ScriptValue[]> => {
  const args: ScriptValue[] = [];

  for (const expression of expressions)
    args.push(await evaluateExpression(expression, context));

  return args;
}

export const evaluateExpression = async (expression: Expression, context: ExecutionContext): Promise<ScriptValue> => {
  switch (expression.kind) {
    case "literal":
      return expression.value;

    case "identifier":
      return readVariable(context, expression.name);

    case "index":
      return readVariable(context, expression.name, await evaluateExpression(expression.index, context));

    case "call":
      return callFunction(context, expression.name, await evaluateArguments(expression.args, context));

    case "unary": {
      const value = await evaluateExpression(expression.operand, context);

      switch (expression.operator) {
        case "-": return -toNumber(value);
        case "+": return toNumber(value);
        case "!": return !toBoolean(value);
      }

      throw new ScriptError(`unknown operator '${expression.operator}'`);
    }

    case "binary":
      return binaryOperation(expression.operator, await evaluateExpression(expression.left, context), await evaluateExpression(expression.right, context));

    case "logical": {
      const left = await evaluateExpression(expression.left, context);

      if (expression.operator == "&&" ? !toBoolean(left) : toBoolean(left))
        return left;

      return evaluateExpression(expression.right, context);
    }

    case "conditional":
      return toBoolean(await evaluateExpression(expression.test, context))
        ? evaluateExpression(expression.consequent, context)
        : evaluateExpression(expression.alternate, context);
  }
}

// ---------------------------------------------------------------------------------------------
// interpreter
// ---------------------------------------------------------------------------------------------

export enum ControlFlow { Normal, Return, Break, Continue }

export type ScriptCommand = (args: ScriptValue[], statement: Statement) => Promise<void> | void;

export type ExecutionContext = EvaluationContext & {
  /** statement level calls that are commands rather than value functions */
  commands: { [name: string]: ScriptCommand },
  userFunctions: UserFunctionTable,
  /** receives the value of a statement that is a bare expression (neither a command nor an assignment) */
  onExpression?: (value: ScriptValue, statement: Statement) => ControlFlow,
  executedCommandCount: number,
  loopIterations: number,
  callDepth: number,
  /** parameters and `var` variables of the user function that is running, null outside of functions */
  locals: ScriptVariables | null,
  /** value of the last `return expression` */
  returnValue: ScriptValue,
};

/**
 * Builds the context that runs a program. A user function may not reuse the name of a command or of
 * a built-in function, this is reported here so that a script fails before it starts trading.
 */
export const createExecutionContext = (evaluation: EvaluationContext, options: Partial<ExecutionContext> = {}): ExecutionContext => {
  const context: ExecutionContext = {
    commands: {},
    userFunctions: {},
    executedCommandCount: 0,
    loopIterations: 0,
    callDepth: 0,
    locals: null,
    returnValue: null,
    ...evaluation,
    ...options,
  };

  for (const userFunction of Object.values(context.userFunctions)) {
    if (userFunction.name in context.commands || userFunction.name in context.functions)
      throw new ScriptError(`function '${userFunction.name}' is already a built-in function`, userFunction.line);
  }

  return context;
}

/** Runs a user function by name; `init` and `main` are run this way too. Returns the value of its `return`. */
export const runFunction = (context: ExecutionContext, name: string, args: ScriptValue[] = []): Promise<ScriptValue> => {
  const userFunction = context.userFunctions[name];
  if (!userFunction)
    throw new ScriptError(`unknown function '${name}'`);

  return callUserFunction(context, userFunction, args);
}

const callUserFunction = async (context: ExecutionContext, userFunction: UserFunction, args: ScriptValue[]): Promise<ScriptValue> => {
  if (args.length > userFunction.parameters.length)
    throw new ScriptError(`function '${userFunction.name}' takes ${userFunction.parameters.length} parameter(s) but ${args.length} were given`);

  if (context.callDepth >= MAX_CALL_DEPTH)
    throw new ScriptError(`function '${userFunction.name}' is nested too deeply`);

  // a missing argument is null; every call gets its own locals
  const locals: ScriptVariables = {};
  userFunction.parameters.forEach((parameter, i) => locals[parameter] = i < args.length ? args[i] : null);

  const outerLocals = context.locals;
  context.locals = locals;
  context.callDepth++;
  context.returnValue = null;

  try {
    // `return` inside the function only leaves the function
    await executeStatements(userFunction.body, context);
  } finally {
    context.locals = outerLocals;
    context.callDepth--;
  }

  const value = context.returnValue;
  context.returnValue = null;

  return value;
}

export const executeStatements = async (statements: Statement[], context: ExecutionContext): Promise<ControlFlow> => {
  for (const statement of statements) {
    var flow: ControlFlow;

    try {
      flow = await executeStatement(statement, context);
    } catch (error) {
      throw toScriptError(error, statement.line);
    }

    if (flow != ControlFlow.Normal)
      return flow;
  }

  return ControlFlow.Normal;
}

const executeStatement = async (statement: Statement, context: ExecutionContext): Promise<ControlFlow> => {
  switch (statement.kind) {
    case "assign": {
      const index = statement.index == null ? undefined : await evaluateExpression(statement.index, context);

      // `var name = ...` declares a local; assigning an existing local updates it. Outside of a function `var` is a plain assignment.
      if (context.locals != null) {
        const local = localKey(statement.name, index);

        if (statement.local || local in context.locals) {
          context.locals[local] = await evaluateExpression(statement.value, context);
          return ControlFlow.Normal;
        }
      }

      const key = variableKey(context.symbol, statement.name, index);

      // `@@name = ...` only sets the initial value
      if (statement.initialOnly && context.variables[key] != null)
        return ControlFlow.Normal;

      context.variables[key] = await evaluateExpression(statement.value, context);
      return ControlFlow.Normal;
    }

    case "expression": {
      const expression = statement.expression;

      if (expression.kind == "call") {
        const command = context.commands[expression.name];
        if (command) {
          await command(await evaluateArguments(expression.args, context), statement);
          context.executedCommandCount++;
          return ControlFlow.Normal;
        }
      }

      const value = await evaluateExpression(expression, context);
      return context.onExpression ? context.onExpression(value, statement) : ControlFlow.Normal;
    }

    case "if": {
      for (const branch of statement.branches) {
        if (toBoolean(await evaluateExpression(branch.condition, context)))
          return executeStatements(branch.body, context);
      }

      return statement.elseBody ? executeStatements(statement.elseBody, context) : ControlFlow.Normal;
    }

    case "while": {
      while (toBoolean(await evaluateExpression(statement.condition, context))) {
        if (++context.loopIterations > MAX_LOOP_ITERATIONS)
          throw new ScriptError(`while loop exceeded ${MAX_LOOP_ITERATIONS} iterations in one execution`);

        // a loop without network calls never leaves the microtask queue and would freeze every session
        await yieldToEventLoop();

        const flow = await executeStatements(statement.body, context);

        if (flow == ControlFlow.Break)
          break;

        if (flow == ControlFlow.Return)
          return flow;
      }

      return ControlFlow.Normal;
    }

    case "return":
      context.returnValue = statement.value ? await evaluateExpression(statement.value, context) : null;
      return ControlFlow.Return;

    case "break":
      return ControlFlow.Break;

    case "continue":
      return ControlFlow.Continue;
  }
}
