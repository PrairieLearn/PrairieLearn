// @ts-check

/// <reference types="jquery" />

(() => {
  const greekLetters = new Set([
    'Gamma',
    'Delta',
    'Theta',
    'Lambda',
    'Xi',
    'Pi',
    'Sigma',
    'Upsilon',
    'Phi',
    'Psi',
    'Omega',
    'alpha',
    'beta',
    'gamma',
    'delta',
    'epsilon',
    'zeta',
    'eta',
    'theta',
    'iota',
    'kappa',
    'lambda',
    'mu',
    'nu',
    'xi',
    'omicron',
    'pi',
    'rho',
    'sigma',
    'tau',
    'upsilon',
    'phi',
    'chi',
    'psi',
    'omega',
  ]);

  // Some uppercase unicode characters don't have matching built-in Latex macros. We need a lookup
  // of the correct unicode equivalent to set up the inline replacement as for the other letters.
  const greekLettersToUnicode = new Map(
    Object.entries({
      Alpha: '391',
      Beta: '392',
      Epsilon: '395',
      Zeta: '396',
      Eta: '397',
      Iota: '399',
      Kappa: '39A',
      Mu: '39C',
      Nu: '39D',
      Omicron: '39F',
      Rho: '3A1',
      Tau: '3A4',
      Chi: '3A7',
    }),
  );

  const trigFunctions = new Set([
    'acos',
    'acosh',
    'arccos',
    'arcsin',
    'arctan',
    'arctan2',
    'asin',
    'asinh',
    'atan',
    'atan2',
    'atanh',
    'cos',
    'cosh',
    'cot',
    'csc',
    'exp',
    'sec',
    'sin',
    'sinh',
    'tan',
    'tanh',
  ]);

  const defaultFunctions = new Set([
    'Abs',
    'abs',
    'exp',
    'factorial',
    'ln',
    'log',
    'Max',
    'max',
    'Min',
    'min',
    'sgn',
    'sign',
  ]);

  const mathJSONUnaryFunctionHeads = new Set([
    'Abs',
    'AiryAi',
    'AiryBi',
    'Arccos',
    'Arccot',
    'Arccsc',
    'Arcosh',
    'Arcoth',
    'Arcsch',
    'Arcsec',
    'Arcsin',
    'Arctan',
    'Arsech',
    'Arsinh',
    'Artanh',
    'Ceil',
    'Cos',
    'Cosh',
    'Cot',
    'Coth',
    'Csc',
    'Csch',
    'Conjugate',
    'Denominator',
    'Digamma',
    'Erf',
    'Erfc',
    'ErfInv',
    'Exp',
    'Exp2',
    'Factorial',
    'Factorial2',
    'Fibonacci',
    'Floor',
    'FresnelC',
    'FresnelS',
    'Gamma',
    'GammaLn',
    'Heaviside',
    'Imaginary',
    'Lb',
    'LambertW',
    'Lg',
    'Log10',
    'Log2',
    'Negate',
    'Numerator',
    'Real',
    'Sec',
    'Sech',
    'Sign',
    'Sin',
    'Sinc',
    'Sinh',
    'Sqrt',
    'Square',
    'Subfactorial',
    'Tan',
    'Tanh',
    'Zeta',
  ]);

  const mathJSONBinaryFunctionHeads = new Set([
    'BesselI',
    'BesselJ',
    'BesselK',
    'BesselY',
    'Beta',
    'Binomial',
    'Mod',
    'PolyGamma',
  ]);

  const mathJSONNumericVariadicFunctionHeads = new Set(['GCD', 'LCM', 'Max', 'Min']);
  const mathJSONLogicalVariadicFunctionHeads = new Set(['And', 'Or', 'Xor']);
  const mathJSONVariadicFunctionHeads = new Set([
    ...mathJSONNumericVariadicFunctionHeads,
    ...mathJSONLogicalVariadicFunctionHeads,
  ]);
  const mathJSONRelationHeads = new Set([
    'Equal',
    'Greater',
    'GreaterEqual',
    'Less',
    'LessEqual',
    'NotEqual',
  ]);
  const mathJSONSetHeads = new Set(['Set', 'Interval', 'Union', 'Intersection']);
  const mathJSONTupleHeads = new Set(['List', 'Tuple', 'Single', 'Pair', 'Triple']);

  /**
   * The English and Greek alphabet virtual keyboards are always the same for all elements,
   * so we initialize them once and only swap out the math symbol keyboard per-element.
   * @type {import('mathlive').VirtualKeyboardLayout[]}
   */
  const defaultKeyboardLayouts = [
    {
      label: 'abc',
      rows: [
        [
          { label: 'q', class: 'tex hide-shift', shift: 'Q' },
          { label: 'w', class: 'tex hide-shift', shift: 'W' },
          { label: 'e', class: 'tex hide-shift', shift: 'E' },
          { label: 'r', class: 'tex hide-shift', shift: 'R' },
          { label: 't', class: 'tex hide-shift', shift: 'T' },
          { label: 'y', class: 'tex hide-shift', shift: 'Y' },
          { label: 'u', class: 'tex hide-shift', shift: 'U' },
          { label: 'i', class: 'tex hide-shift', shift: 'I' },
          { label: 'o', class: 'tex hide-shift', shift: 'O' },
          { label: 'p', class: 'tex hide-shift', shift: 'P' },
        ],
        [
          { label: 'a', class: 'tex hide-shift', shift: 'A' },
          { label: 's', class: 'tex hide-shift', shift: 'S' },
          { label: 'd', class: 'tex hide-shift', shift: 'D' },
          { label: 'f', class: 'tex hide-shift', shift: 'F' },
          { label: 'g', class: 'tex hide-shift', shift: 'G' },
          { label: 'h', class: 'tex hide-shift', shift: 'H' },
          { label: 'j', class: 'tex hide-shift', shift: 'J' },
          { label: 'k', class: 'tex hide-shift', shift: 'K' },
          { label: 'l', class: 'tex hide-shift', shift: 'L' },
          { label: '[backspace]', shift: undefined, class: 'small hide-shift' },
        ],
        [
          { label: '[shift]', width: 1 },
          { label: 'z', class: 'tex hide-shift', shift: 'Z' },
          { label: 'x', class: 'tex hide-shift', shift: 'X' },
          { label: 'c', class: 'tex hide-shift', shift: 'C' },
          { label: 'v', class: 'tex hide-shift', shift: 'V' },
          { label: 'b', class: 'tex hide-shift', shift: 'B' },
          { label: 'n', class: 'tex hide-shift', shift: 'N' },
          { label: 'm', class: 'tex hide-shift', shift: 'M' },
          { label: '[left]', class: 'small hide-shift' },
          { label: '[right]', class: 'small hide-shift' },
        ],
      ],
    },
    {
      label: '&alpha;&beta;&gamma;',
      rows: [
        [
          {
            label: '<i>&#x03f5;</i>',
            class: 'tex hide-shift',
            insert: '\\epsilon',
            shift: '\u0395',
          },
          {
            label: '<i>&rho;</i>',
            class: 'tex hide-shift',
            insert: '\\rho',
            shift: '\u03A1',
          },
          {
            label: '<i>&tau;</i>',
            class: 'tex hide-shift',
            insert: '\\tau',
            shift: '\u03A4',
          },
          {
            label: '<i>&upsilon;</i>',
            class: 'tex hide-shift',
            insert: '\\upsilon',
            shift: '\\Upsilon',
          },
          {
            label: '<i>&theta;</i>',
            class: 'tex hide-shift',
            insert: '\\theta',
            shift: '\\Theta',
          },
          {
            label: '<i>&iota;</i>',
            class: 'tex hide-shift',
            insert: '\\iota',
            shift: '\u0399',
          },
          {
            label: '<i>&omicron;</i>',
            class: 'tex hide-shift',
            insert: '\\omicron',
            shift: '\u039F',
          },
          {
            label: '<i>&pi;</i>',
            class: 'tex hide-shift',
            insert: '\\pi',
            shift: '\\Pi',
          },
          '[separator-5]',
        ],
        [
          '[separator-5]',
          {
            label: '<i>&alpha;</i>',
            class: 'tex hide-shift',
            insert: '\\alpha',
            shift: '\u0391',
          },
          {
            label: '<i>&sigma;</i>',
            class: 'tex hide-shift',
            insert: '\\sigma',
            shift: '\\Sigma',
          },
          {
            label: '<i>&delta;</i>',
            class: 'tex hide-shift',
            insert: '\\delta',
            shift: '\\Delta',
          },
          {
            latex: '\\phi',
            class: 'tex hide-shift',
            insert: '\\phi',
            shift: '\\Phi',
          },
          {
            label: '<i>&gamma;</i>',
            class: 'tex hide-shift',
            insert: '\\gamma',
            shift: '\\Gamma',
          },
          {
            label: '<i>&eta;</i>',
            class: 'tex hide-shift',
            insert: '\\eta',
            shift: '\u0397',
          },
          {
            label: '<i>&xi;</i>',
            class: 'tex hide-shift',
            insert: '\\xi',
            shift: '\\Xi',
          },
          {
            label: '<i>&kappa;</i>',
            class: 'tex hide-shift',
            insert: '\\kappa',
            shift: '\u039A',
          },
          {
            label: '<i>&lambda;</i>',
            class: 'tex hide-shift',
            insert: '\\lambda',
            shift: '\\Lambda',
          },
          {
            label: '[backspace]',
            shift: undefined,
            class: 'small hide-shift',
            width: 1,
          },
        ],
        [
          { label: '[shift]', width: 1 },
          {
            label: '<i>&zeta;</i>',
            class: 'tex hide-shift',
            insert: '\\zeta',
            shift: '\u0396',
          },
          {
            label: '<i>&chi;</i>',
            class: 'tex hide-shift',
            insert: '\\chi',
            shift: '\u03A7',
          },
          {
            label: '<i>&psi;</i>',
            class: 'tex hide-shift',
            insert: '\\psi',
            shift: '\\Psi',
          },
          {
            label: '<i>&omega;</i>',
            class: 'tex hide-shift',
            insert: '\\omega',
            shift: '\\Omega',
          },
          {
            label: '<i>&beta;</i>',
            class: 'tex hide-shift',
            insert: '\\beta',
            shift: '\u0392',
          },
          {
            label: '<i>&nu;</i>',
            class: 'tex hide-shift',
            insert: '\\nu',
            shift: '\u039D',
          },
          {
            label: '<i>&mu;</i>',
            class: 'tex hide-shift',
            insert: '\\mu',
            shift: '\u039C',
          },
          { label: '[left]', class: 'small hide-shift' },
          { label: '[right]', class: 'small hide-shift' },
        ],
      ],
    },
  ];

  // Bullet (U+2022), bullet operator (U+2219), and asterisk operator (U+2217)
  const unicodeMultiplicationKeys = new Set(['•', '∙', '∗']);

  /**
   * @param {import('mathlive').MathfieldElement} mf
   * @returns {boolean} Whether there is currently a selection in the mathfield
   */
  const isSelected = (mf) => {
    const firstSelection = mf.selection?.ranges?.[0];
    return firstSelection && firstSelection[1] !== firstSelection[0];
  };

  /**
   * @template {object} T
   * @param {T} proxiedObject The object to wrap with the shortcut proxy
   * @param {import('mathlive').MathfieldElement} mf The mathfield element
   * @returns {T} A proxy that applies shortcut replacements to string values when accessed
   */
  const makeShortcutProxy = (proxiedObject, mf) => {
    /** @type {ProxyHandler<T>} */
    const shortcutProxyHandler = {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);

        if (value === null) {
          return value;
        }

        if (typeof value === 'object') {
          return wrapWithProxy(value);
        }

        if (typeof value === 'function') {
          return value.bind(target);
        }

        if (
          value &&
          typeof value === 'string' &&
          isSelected(mf) &&
          !value.includes('\\left(#@\\right)')
        ) {
          return value.replace('#@', '\\left(#@\\right)');
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    };

    /**
     * @param {object} target
     */
    function wrapWithProxy(target) {
      return new Proxy(target, shortcutProxyHandler);
    }

    return /** @type {T} */ (wrapWithProxy(proxiedObject));
  };

  /** @type {Map<string, import('@cortex-js/compute-engine').LatexSyntax>} */
  const latexSyntaxCache = new Map();

  /**
   * @param {HTMLElement} el
   * @returns {import('@cortex-js/compute-engine').LatexSyntax} The LatexSyntax instance
   */
  function createSyntax(el) {
    const variables = el.dataset.variables?.split(',').filter(Boolean) ?? [];
    const customFunctions = el.getAttribute('custom-functions')?.split(',').filter(Boolean) ?? [];
    const allowTrig = el.hasAttribute('allow-trig');
    const allowSets = el.hasAttribute('allow-sets');
    const cacheKey = JSON.stringify([
      allowTrig,
      allowSets,
      customFunctions.toSorted(),
      variables.toSorted(),
    ]);
    let latexSyntax = latexSyntaxCache.get(cacheKey);
    if (!latexSyntax) {
      const {
        LatexSyntax,
        CORE_DICTIONARY,
        SYMBOLS_DICTIONARY,
        ALGEBRA_DICTIONARY,
        LOGIC_DICTIONARY,
        SETS_DICTIONARY,
        INEQUALITIES_DICTIONARY,
        ARITHMETIC_DICTIONARY,
        COMPLEX_DICTIONARY,
        TRIGONOMETRY_DICTIONARY,
        CALCULUS_DICTIONARY,
        LINEAR_ALGEBRA_DICTIONARY,
        STATISTICS_DICTIONARY,
        UNITS_DICTIONARY,
        OTHERS_DICTIONARY,
        // @ts-expect-error - Load UMD module
      } = /** @type {typeof import('@cortex-js/compute-engine')} */ (window.ComputeEngine);

      // https://github.com/cortex-js/compute-engine/blob/b8db7dbf7ebd39d65b1c9f071936226ee2ce4885/src/compute-engine/latex-syntax/dictionary/default-dictionary.ts#L82-L103
      latexSyntax = new LatexSyntax({
        parseStrict: false,
        dictionary: [
          ...CORE_DICTIONARY,
          ...SYMBOLS_DICTIONARY,
          ...ALGEBRA_DICTIONARY,
          ...LOGIC_DICTIONARY,
          ...INEQUALITIES_DICTIONARY,
          ...ARITHMETIC_DICTIONARY.map((entry) => {
            const head = entry.name ?? ('symbolTrigger' in entry ? entry.symbolTrigger : undefined);
            if (!head || !['Ln', 'Log', 'ln', 'log'].includes(head)) return entry;
            const parse =
              /** @type {import('@cortex-js/compute-engine').ExpressionParseHandler} */ (
                entry.parse
              );
            return {
              ...entry,
              parse: /** @type {import('@cortex-js/compute-engine').ExpressionParseHandler} */ (
                (parser, until) => {
                  parser.skipSpace();
                  // Keep CE's handling of grouped arguments, log bases, and function powers.
                  if (['<{>', '_', '^'].includes(parser.peek)) return parse(parser, until);
                  const name = head === 'ln' ? 'Ln' : head === 'log' ? 'Log' : head;
                  const args = parser.parseArguments('enclosure');
                  if (args !== null) return [name, ...args];

                  // Bare arguments include juxtaposed factors (ln 2x), but not explicit products.
                  const argument = parser.parseExpression({
                    minPrec: 391,
                    condition: (p) =>
                      ['*', '\\cdot', '\\times', '/', '\\div'].includes(p.peek) ||
                      (until?.condition?.(p) ?? false),
                  });
                  if (argument === null) return name;
                  if (Array.isArray(argument) && argument[0] === 'InvisibleOperator') {
                    // A following parenthesized factor ends the bare argument: ln 8(x+1).
                    const boundary = argument.findIndex((arg, index) => {
                      if (index <= 1) return false;
                      while (
                        Array.isArray(arg) &&
                        ['Power', 'Factorial', 'Factorial2'].includes(arg[0])
                      ) {
                        arg = arg[1];
                      }
                      return Array.isArray(arg) && arg[0] === 'Delimiter';
                    });
                    if (boundary !== -1) {
                      const value = boundary === 2 ? argument[1] : argument.slice(0, boundary);
                      return ['InvisibleOperator', [name, value], ...argument.slice(boundary)];
                    }
                  }
                  return [name, argument];
                }
              ),
            };
          }),
          ...COMPLEX_DICTIONARY,
          ...CALCULUS_DICTIONARY,
          ...LINEAR_ALGEBRA_DICTIONARY,
          ...STATISTICS_DICTIONARY,
          ...UNITS_DICTIONARY,
          ...OTHERS_DICTIONARY,
          ...variables.map((variable) => ({
            kind: /** @type {'symbol'} */ ('symbol'),
            latexTrigger: variable,
            parse: variable,
          })),
          ...['oo', 'inf', 'infty', 'infinity'].map((latexTrigger) => ({
            latexTrigger,
            parse: 'PositiveInfinity',
          })),
          ...customFunctions.flatMap((fun) =>
            [
              { latexTrigger: fun },
              { symbolTrigger: fun },
              // MathLive wraps typed function names in upright text, which would
              // otherwise change single-letter names (e.g. f becomes f_upright).
              { latexTrigger: `\\operatorname{\\mathrm{${fun}}}` },
            ].map((trigger) => ({
              kind: /** @type {'function'} */ ('function'),
              ...trigger,
              parse: fun,
            })),
          ),
          ...(allowTrig ? TRIGONOMETRY_DICTIONARY : []),
          ...(allowSets
            ? [
                ...SETS_DICTIONARY,
                ...['|', 'u', 'U', 'cup'].map((latexTrigger) => ({
                  latexTrigger,
                  kind: /** @type {'infix'} */ ('infix'),
                  precedence: 350,
                  parse: 'Union',
                })),
                ...['&', 'cap'].map((latexTrigger) => ({
                  latexTrigger,
                  kind: /** @type {'infix'} */ ('infix'),
                  precedence: 350,
                  parse: 'Intersection',
                })),
              ]
            : []),
        ],
      });
      latexSyntaxCache.set(cacheKey, latexSyntax);
    }
    return latexSyntax;
  }

  /**
   *
   * @param {import('@cortex-js/compute-engine').LatexSyntax} ls
   * @param {string} latex
   * @returns {import('@cortex-js/compute-engine').MathJsonExpression} parsed MathJSON expression
   */
  function parseLatex(ls, latex) {
    try {
      return ls.parse(latex) ?? 'Nothing';
    } catch {
      return ['Error', 'Unknown parse error'];
    }
  }

  /**
   * A user-facing client error message with the LaTeX source range it refers
   * to, when the parser reported one.
   * @typedef {{ message: string, sourceOffsets: [number, number] | null }} ClientErrorItem
   */

  /**
   * @param {import('@cortex-js/compute-engine').MathJsonExpression} expr
   * @returns {ClientErrorItem[]} User-facing formula editor parse errors
   */
  function collectMathJSONParseErrors(expr) {
    if (Array.isArray(expr)) {
      if (expr[0] === 'Error') {
        return [{ message: formatMathJSONParseError(expr), sourceOffsets: null }];
      }
      return Array.from(expr.slice(1)).flatMap(collectMathJSONParseErrors);
    }

    if (expr && typeof expr === 'object' && 'fn' in expr) {
      const fn = expr.fn;
      if (Array.isArray(fn) && fn[0] === 'Error') {
        return [
          {
            message: formatMathJSONParseError(fn),
            sourceOffsets: isSourceOffset(expr.sourceOffsets) ? expr.sourceOffsets : null,
          },
        ];
      }
      // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
      return collectMathJSONParseErrors(fn);
    }

    return [];
  }

  const sourceErrorColor = '#dc3545';
  const literalErrorColorRun = new RegExp(
    String.raw`\\textcolor\{${sourceErrorColor}\}\{([a-zA-Z0-9+-]+)\}`,
    'g',
  );

  /**
   * @param {unknown} value
   * @returns {value is [number, number]} Whether the value is a valid source-offset tuple.
   */
  function isSourceOffset(value) {
    return (
      Array.isArray(value) &&
      value.length === 2 &&
      Number.isInteger(value[0]) &&
      Number.isInteger(value[1]) &&
      value[0] >= 0 &&
      value[1] >= value[0]
    );
  }

  /**
   * @param {unknown} expr
   * @param {{ allowSets: boolean }} options
   * @returns {string[]} Student-safe conversion errors that can be checked without SymPy
   */
  function collectMathJSONConversionErrors(expr, options) {
    if (Array.isArray(expr)) {
      const [head, ...args] = expr;
      if (typeof head !== 'string') return [];

      const arityError = validateMathJSONArity(head, args, options);
      if (arityError) return [arityError];

      const childErrors = args.flatMap((arg) => collectMathJSONConversionErrors(arg, options));
      if (childErrors.length > 0) return childErrors;

      if (head === 'String') return ['Text values cannot be used as symbolic expressions.'];

      if (requiresNumericMathJSONArgs(head, args, options)) {
        const numericArgs = head === 'Apply' ? args.slice(1) : args;
        for (const arg of numericArgs) {
          if (!isNumericMathJSONExpression(arg, options)) return ['Expected a numeric expression.'];
        }
      }

      if (mathJSONRelationHeads.has(head)) {
        for (const arg of args) {
          if (!isNumericMathJSONExpression(arg, options)) return ['Expected a numeric expression.'];
        }
      }

      if (head === 'Not' && !isLogicalMathJSONExpression(args[0], options)) {
        return ['Expected a logical expression.'];
      }

      if (mathJSONLogicalVariadicFunctionHeads.has(head)) {
        for (const arg of args) {
          if (!isLogicalMathJSONExpression(arg, options)) return ['Expected a logical expression.'];
        }
      }

      return [];
    }

    if (expr && typeof expr === 'object') {
      // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
      if ('fn' in expr) return collectMathJSONConversionErrors(expr.fn, options);
    }

    return [];
  }

  /**
   * @param {import('@cortex-js/compute-engine').MathJsonExpression} expr
   * @param {{ allowSets: boolean }} options
   * @returns {ClientErrorItem[]} User-facing formula editor errors
   */
  function collectMathJSONClientErrors(expr, options) {
    const parseErrors = collectMathJSONParseErrors(expr);
    if (parseErrors.length > 0) return parseErrors;
    return collectMathJSONConversionErrors(expr, options).map((message) => ({
      message,
      sourceOffsets: null,
    }));
  }

  /**
   * @param {string} head
   * @param {unknown[]} args
   * @param {{ allowSets: boolean }} options
   * @returns {string | null} A student-safe arity error, if present
   */
  function validateMathJSONArity(head, args, options) {
    if (mathJSONUnaryFunctionHeads.has(head)) return requireMathJSONArity(head, args, 1);
    if (mathJSONBinaryFunctionHeads.has(head)) return requireMathJSONArity(head, args, 2);
    if (mathJSONVariadicFunctionHeads.has(head)) return requireMathJSONArity(head, args, 1, null);
    if (mathJSONRelationHeads.has(head)) return requireMathJSONArity(head, args, 2, null);
    if (head === 'List' && options.allowSets) return requireMathJSONArity(head, args, 2);

    switch (head) {
      case 'Error':
      case 'Rational':
      case 'Log':
      case 'Ln':
        return requireMathJSONArity(head, args, 1, 2);
      case 'Apply':
      case 'Add':
      case 'Subtract':
      case 'Multiply':
      case 'InvisibleOperator':
      case 'Union':
      case 'Intersection':
        return requireMathJSONArity(head, args, 1, null);
      case 'Divide':
        return requireMathJSONArity(head, args, 2, null);
      case 'Power':
      case 'Root':
      case 'Arctan2':
      case 'Pair':
      case 'Interval':
      case 'KroneckerDelta':
        return requireMathJSONArity(head, args, 2);
      case 'Not':
      case 'Single':
      case 'Symbol':
      case 'Open':
        return requireMathJSONArity(head, args, 1);
      case 'Triple':
        return requireMathJSONArity(head, args, 3);
      default:
        return null;
    }
  }

  /**
   * @param {string} head
   * @param {unknown[]} args
   * @param {number} minCount
   * @param {number | null} [maxCount]
   * @returns {string | null} A student-safe arity error, if present
   */
  function requireMathJSONArity(head, args, minCount, maxCount = minCount) {
    if (maxCount === null) {
      if (args.length < minCount) {
        return `${head} expects at least ${minCount} ${pluralizeArg(minCount)}.`;
      }
      return null;
    }

    if (minCount === maxCount) {
      if (args.length !== minCount) {
        return `${head} expects exactly ${minCount} ${pluralizeArg(minCount)}.`;
      }
      return null;
    }

    if (args.length < minCount || args.length > maxCount) {
      return `${head} expects between ${minCount} and ${maxCount} arguments.`;
    }
    return null;
  }

  /**
   * @param {number} count
   * @returns {string} Singular or plural argument label
   */
  function pluralizeArg(count) {
    return count === 1 ? 'argument' : 'arguments';
  }

  /**
   * @param {string} head
   * @param {unknown[]} args
   * @param {{ allowSets: boolean }} options
   * @returns {boolean} Whether all arguments must be numeric
   */
  function requiresNumericMathJSONArgs(head, args, options) {
    if (
      mathJSONUnaryFunctionHeads.has(head) ||
      mathJSONBinaryFunctionHeads.has(head) ||
      mathJSONNumericVariadicFunctionHeads.has(head)
    ) {
      return true;
    }

    switch (head) {
      case 'Apply':
      case 'Add':
      case 'Multiply':
      case 'InvisibleOperator':
      case 'Divide':
      case 'Power':
      case 'Root':
      case 'Rational':
      case 'Arctan2':
      case 'Log':
      case 'Ln':
      case 'KroneckerDelta':
        return true;
      case 'Subtract':
        return !(
          options.allowSets && args.every((arg) => mathJSONExpressionKind(arg, options) === 'set')
        );
      default:
        return false;
    }
  }

  /**
   * @param {unknown} expr
   * @param {{ allowSets: boolean }} options
   * @returns {boolean} Whether the expression is numeric-like
   */
  function isNumericMathJSONExpression(expr, options) {
    return mathJSONExpressionKind(expr, options) === 'numeric';
  }

  /**
   * @param {unknown} expr
   * @param {{ allowSets: boolean }} options
   * @returns {boolean} Whether the expression is logical-like
   */
  function isLogicalMathJSONExpression(expr, options) {
    return mathJSONExpressionKind(expr, options) === 'logical';
  }

  /**
   * @param {unknown} expr
   * @param {{ allowSets: boolean }} options
   * @returns {'numeric' | 'logical' | 'set' | 'collection' | 'string' | 'error' | 'unknown'} Broad MathJSON result kind
   */
  function mathJSONExpressionKind(expr, options) {
    if (typeof expr === 'number') return 'numeric';
    if (typeof expr === 'boolean') return 'logical';
    if (typeof expr === 'string') {
      if (isMathJSONStringLiteral(expr)) return 'string';
      if (expr === 'True' || expr === 'False') return 'logical';
      if (expr === 'EmptySet') return 'set';
      return 'numeric';
    }

    if (Array.isArray(expr)) {
      const head = expr[0];
      if (head === 'Error') return 'error';
      if (head === 'String') return 'string';
      if (
        head === 'Not' ||
        mathJSONRelationHeads.has(head) ||
        mathJSONLogicalVariadicFunctionHeads.has(head)
      ) {
        return 'logical';
      }
      if (mathJSONSetHeads.has(head)) return 'set';
      if (head === 'List' && options.allowSets) return 'set';
      if (mathJSONTupleHeads.has(head)) return 'collection';
      if (head === 'Delimiter' && expr.length === 2) {
        // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
        return mathJSONExpressionKind(expr[1], options);
      }
      if (head === 'Delimiter' && options.allowSets) return 'set';
      return 'numeric';
    }

    if (expr && typeof expr === 'object') {
      if ('str' in expr) return 'string';
      if ('sym' in expr && (expr.sym === 'True' || expr.sym === 'False')) return 'logical';
      if ('sym' in expr && expr.sym === 'EmptySet') return 'set';
      if ('num' in expr || 'sym' in expr) return 'numeric';
      // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
      if ('fn' in expr) return mathJSONExpressionKind(expr.fn, options);
      return 'unknown';
    }

    return 'unknown';
  }

  /**
   * @param {string} value
   * @returns {boolean} Whether the string uses MathJSON string-literal quotes
   */
  function isMathJSONStringLiteral(value) {
    return value.length >= 2 && value[0] === value.at(-1) && (value[0] === "'" || value[0] === '"');
  }

  /**
   * @param {unknown[]} expr
   * @returns {string} User-facing parse error message
   */
  function formatMathJSONParseError(expr) {
    const { code, details } = getMathJSONErrorCode(expr[1]);
    const detail = details[0] ?? formatMathJSONParseErrorPart(expr[2]);

    switch (code) {
      case 'missing':
        return 'Fill in the empty box.';
      case 'unexpected-command':
        return detail
          ? `'${detail}' is not a recognized symbol.`
          : 'This symbol is not recognized.';
      case 'unexpected-delimiter':
        return detail ? `There is an unmatched '${detail}'.` : 'There is an unmatched parenthesis.';
      case 'unexpected-operator':
        return detail
          ? `'${detail}' is missing a value next to it.`
          : 'An operator is missing a value.';
      case 'expected-operand':
        return 'A value is missing.';
      case 'unexpected-token':
        return detail ? `'${detail}' cannot be used here.` : 'This character cannot be used here.';
      case 'invalid-symbol':
        return 'This symbol cannot be used here.';
      default:
        return 'This expression could not be understood.';
    }
  }

  /**
   * @param {unknown} expr
   * @returns {{ code: string, details: string[] }} The error code and structured details
   */
  function getMathJSONErrorCode(expr) {
    if (Array.isArray(expr) && expr[0] === 'ErrorCode') {
      return {
        code: formatMathJSONParseErrorPart(expr[1]),
        details: expr.slice(2).map(formatMathJSONParseErrorPart).filter(Boolean),
      };
    }

    return { code: formatMathJSONParseErrorPart(expr), details: [] };
  }

  /**
   * @param {unknown} expr
   * @returns {string} One formatted MathJSON error component
   */
  function formatMathJSONParseErrorPart(expr) {
    if (expr === undefined || expr === null) return '';
    if (typeof expr === 'string') return stripMathJSONStringQuotes(expr);
    if (typeof expr === 'number' || typeof expr === 'boolean') return String(expr);

    if (Array.isArray(expr)) {
      // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
      if (expr[0] === 'LatexString') return formatMathJSONParseErrorPart(expr[1]);
      if (expr[0] === 'Error') return formatMathJSONParseError(expr);
      if (expr[0] === 'ErrorCode') {
        const { code, details } = getMathJSONErrorCode(expr);
        return [code, ...details].join(': ');
      }
    }

    if (typeof expr === 'object') {
      if ('str' in expr && typeof expr.str === 'string') return stripMathJSONStringQuotes(expr.str);
      if ('sym' in expr && typeof expr.sym === 'string') return stripMathJSONStringQuotes(expr.sym);
      if ('num' in expr && typeof expr.num === 'string') return expr.num;
      // eslint-disable-next-line unicorn/no-useless-recursion -- MathJSON expressions are recursive trees.
      if ('fn' in expr) return formatMathJSONParseErrorPart(expr.fn);
    }

    return String(expr);
  }

  /**
   * @param {string} value
   * @returns {string} MathJSON string value without matching quote delimiters
   */
  function stripMathJSONStringQuotes(value) {
    if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === "'" || value[0] === '"')) {
      return value.slice(1, -1);
    }
    return value;
  }

  /**
   * The value that error feedback was rendered for, the rendered prompts, and
   * the mathfield ranges they refer to (used to emphasize the prompt at the
   * caret).
   * @type {WeakMap<HTMLElement, { value: string, prompts: { el: HTMLElement | null, ranges: [number, number][] }[] }>}
   */
  const errorPromptState = new WeakMap();

  /**
   * @param {HTMLElement} inputEl
   * @param {HTMLElement | null | undefined} errorEl
   * @param {import('@cortex-js/compute-engine').MathJsonExpression} mathJSON
   */
  function syncClientParseError(inputEl, errorEl, mathJSON) {
    const items = collectMathJSONClientErrors(mathJSON, {
      allowSets: inputEl.hasAttribute('allow-sets'),
    });
    if (items.length === 0) {
      clearClientParseError(inputEl, errorEl);
      return;
    }
    const rangesPerItem = applySourceErrorHighlights(inputEl, items);
    const promptEls = setClientParseError(
      inputEl,
      errorEl,
      items.map((item) => item.message),
    );
    errorPromptState.set(inputEl, {
      value:
        'getValue' in inputEl
          ? /** @type {import('mathlive').MathfieldElement} */ (inputEl).getValue('latex-unstyled')
          : '',
      prompts: items.map((item, i) => ({ el: promptEls[i] ?? null, ranges: rangesPerItem[i] })),
    });
    updateActiveErrorPrompt(inputEl);
  }

  /**
   * Emphasize the error prompt whose highlighted range contains the caret so
   * students can tell which prompt matches which highlight in the field.
   * @param {HTMLElement} inputEl
   */
  function updateActiveErrorPrompt(inputEl) {
    const state = errorPromptState.get(inputEl);
    if (!state) return;

    const mf = /** @type {import('mathlive').MathfieldElement} */ (inputEl);
    const position =
      'position' in mf && typeof mf.hasFocus === 'function' && mf.hasFocus() ? mf.position : null;
    for (const { el, ranges } of state.prompts) {
      el?.classList.toggle(
        'pl-symbolic-input-error-active',
        position !== null && ranges.some(([start, end]) => position >= start && position <= end),
      );
    }
  }

  /**
   * @param {HTMLElement} inputEl
   * @param {HTMLElement | null | undefined} errorEl
   * @param {string[]} messages
   * @returns {HTMLElement[]} The rendered per-error prompt elements
   */
  function setClientParseError(inputEl, errorEl, messages) {
    if (!inputEl.classList.contains('is-invalid')) inputEl.dataset.clientParseWasValid = 'true';
    inputEl.dataset.clientParseError = 'true';
    inputEl.classList.add('is-invalid');
    inputEl.setAttribute('aria-invalid', 'true');
    if (errorEl) {
      if (!inputEl.hasAttribute('aria-errormessage')) {
        inputEl.dataset.clientParseAddedErrormessage = 'true';
      }
      inputEl.setAttribute('aria-errormessage', errorEl.id);
    }

    if (!errorEl) return [];
    const promptEls = messages.map((message) => {
      const promptEl = document.createElement('span');
      promptEl.className = 'pl-symbolic-input-error-item';
      promptEl.textContent = message;
      return promptEl;
    });
    errorEl.replaceChildren(...promptEls);
    errorEl.classList.remove('invisible');
    return promptEls;
  }

  /**
   * @param {HTMLElement} inputEl
   * @param {HTMLElement | null | undefined} errorEl
   */
  function clearClientParseError(inputEl, errorEl) {
    clearSourceErrorHighlights(inputEl);
    if (inputEl.dataset.clientParseWasValid === 'true') {
      inputEl.classList.remove('is-invalid');
      inputEl.removeAttribute('aria-invalid');
    }
    if (inputEl.dataset.clientParseAddedErrormessage === 'true') {
      inputEl.removeAttribute('aria-errormessage');
    }
    delete inputEl.dataset.clientParseWasValid;
    delete inputEl.dataset.clientParseAddedErrormessage;
    delete inputEl.dataset.clientParseError;
    errorPromptState.delete(inputEl);

    if (!errorEl) return;
    errorEl.textContent = '\u00a0'; // NBSP to preserve element height
    errorEl.classList.add('invisible');
  }

  /**
   * @param {HTMLElement} inputEl
   * @param {ClientErrorItem[]} items
   * @returns {[number, number][][]} The highlighted mathfield ranges for each item
   */
  function applySourceErrorHighlights(inputEl, items) {
    clearSourceErrorHighlights(inputEl);
    if (!('getValue' in inputEl) || !('applyStyle' in inputEl)) return items.map(() => []);

    const mf = /** @type {import('mathlive').MathfieldElement} */ (inputEl);
    // Missing values are reported as a zero-width range: there is no token to
    // color. Each one claims the nearest placeholder atom (`\placeholder{}`,
    // rendered as ▢), which can't be color-styled but accepts a background
    // style; custom shadow CSS then renders that background as a red outline
    // of the glyph instead of a solid fill.
    const offsets = mapLatexOffsets(
      mf,
      items.flatMap(({ sourceOffsets }) => sourceOffsets ?? []),
    );
    /** @type {number[] | undefined} */
    let freePlaceholders;
    return items.map(({ sourceOffsets }) => {
      if (!sourceOffsets) return [];
      const [start, end] = sourceOffsets;
      if (start === end) {
        freePlaceholders ??= collectPlaceholderOffsets(mf);
        const near = offsets.get(start) ?? mf.lastOffset;
        const index = nearestOffsetIndex(freePlaceholders, near);
        if (index === -1) return [];
        const offset = freePlaceholders[index];
        freePlaceholders.splice(index, 1);
        const range = /** @type {[number, number]} */ ([offset, offset + 1]);
        mf.applyStyle({ backgroundColor: sourceErrorColor }, applyStyleOptions(range));
        return [range];
      }
      const range = mathfieldErrorRange(mf, offsets.get(start), offsets.get(end));
      if (!range) return [];
      mf.applyStyle({ color: sourceErrorColor }, applyStyleOptions(range));
      return [range];
    });
  }

  /**
   * @param {import('mathlive').MathfieldElement} mf
   * @returns {number[]} The offsets of all placeholder atoms in the field
   */
  function collectPlaceholderOffsets(mf) {
    const offsets = [];
    for (let offset = 0; offset < mf.lastOffset; offset++) {
      if (mf.getValue(offset, offset + 1, 'latex-unstyled') === '\\placeholder{}') {
        offsets.push(offset);
      }
    }
    return offsets;
  }

  /**
   * @param {number[]} offsets
   * @param {number} target
   * @returns {number} The index of the offset closest to the target, or -1
   */
  function nearestOffsetIndex(offsets, target) {
    let best = -1;
    for (let i = 0; i < offsets.length; i++) {
      if (best === -1 || Math.abs(offsets[i] - target) < Math.abs(offsets[best] - target)) {
        best = i;
      }
    }
    return best;
  }

  /**
   * @param {HTMLElement} inputEl
   */
  function clearSourceErrorHighlights(inputEl) {
    // Restyling a deeply nested MathLive field is expensive even when no styles change.
    if (!errorPromptState.get(inputEl)?.prompts.some(({ ranges }) => ranges.length > 0)) return;
    clearErrorColors(/** @type {import('mathlive').MathfieldElement} */ (inputEl));
  }

  /**
   * @param {import('mathlive').MathfieldElement} mf
   * @param {string} [styled]
   */
  function clearErrorColors(mf, styled = mf.getValue('latex')) {
    // A flat field with only error-colored literals is cheap to clear as a whole,
    // and has no other foreground colors to preserve. Don't inspect its DOM per atom.
    const plain = styled.replace(literalErrorColorRun, '$1');
    if (plain.length === mf.lastOffset && /^[a-zA-Z0-9+-]*$/.test(plain)) {
      if (plain !== styled) mf.applyStyle({ color: 'none' }, applyStyleOptions([0, mf.lastOffset]));
      return;
    }
    // Edits can move the old ranges or extend them when a typed atom inherits red.
    // Read the current styles before writing: getElementInfo also measures layout.
    const styles = Array.from({ length: mf.lastOffset + 1 }, (_, i) => mf.getElementInfo(i)?.style);
    for (const property of /** @type {const} */ (['color', 'backgroundColor'])) {
      let start = null;
      for (let i = 0; i <= styles.length; i++) {
        if (styles[i]?.[property] === sourceErrorColor) {
          start ??= Math.max(0, i - 1);
        } else if (start !== null) {
          if (start < i - 1) {
            mf.applyStyle({ [property]: 'none' }, applyStyleOptions([start, i - 1]));
          }
          start = null;
        }
      }
    }
  }

  /**
   * @param {[number, number]} range
   * @returns {{ range: [number, number], operation: 'set', silenceNotifications: boolean }} Options for non-notifying style updates.
   */
  function applyStyleOptions(range) {
    return { range, operation: 'set', silenceNotifications: true };
  }

  /**
   * @param {import('mathlive').MathfieldElement} mf
   * @param {number | undefined} startOffset
   * @param {number | undefined} endOffset
   * @returns {[number, number] | null} A non-empty MathLive highlight range.
   */
  function mathfieldErrorRange(mf, startOffset, endOffset) {
    if (startOffset === undefined || endOffset === undefined) {
      return mf.lastOffset > 0 ? [0, mf.lastOffset] : null;
    }

    if (endOffset <= startOffset) {
      endOffset = Math.min(mf.lastOffset, startOffset + 1);
      if (endOffset <= startOffset) {
        startOffset = Math.max(0, startOffset - 1);
      }
    }

    if (endOffset <= startOffset) return null;
    return [startOffset, endOffset];
  }

  /**
   * @param {import('mathlive').MathfieldElement} mf
   * @param {number[]} latexOffsets
   * @returns {Map<number, number>} The first field offset reaching each requested LaTeX offset.
   */
  function mapLatexOffsets(mf, latexOffsets) {
    const pending = [...new Set(latexOffsets)].sort((a, b) => a - b);
    const result = new Map();
    const latex = mf.getValue('latex-unstyled');
    let literalPrefix = true;
    let next = 0;
    // Resolve all boundaries in one pass. Nested structures can change how an
    // earlier prefix serializes, so don't binary-search the prefix lengths.
    for (let offset = 0; next < pending.length && offset <= mf.lastOffset; offset++) {
      // Single-character math literals concatenate unchanged. Read one atom
      // at a time until a command, group, or other nonliteral needs MathLive.
      if (literalPrefix && offset > 0) {
        const char = latex.charAt(offset - 1);
        literalPrefix =
          /^[a-zA-Z0-9+-]$/.test(char) &&
          mf.getValue(offset - 1, offset, 'latex-unstyled') === char;
      }
      const length = literalPrefix ? offset : mf.getValue(0, offset, 'latex-unstyled').length;
      while (next < pending.length && pending[next] <= length) {
        result.set(pending[next++], offset);
      }
    }
    return result;
  }

  /**
   * MathLive only renders a placeholder box (▢) for empty fraction/root/etc.
   * slots it created itself; deleting a slot's contents leaves a bare empty
   * group with nothing visible for a missing-value highlight to attach to.
   * Insert a placeholder into each empty group the parser flagged as a
   * missing value so the highlight always has a visible box. Only groups the
   * parser flagged are touched: some empty groups (e.g. an empty exponent)
   * parse cleanly and must not gain a placeholder, which would itself parse
   * as a missing value.
   * @param {import('mathlive').MathfieldElement} mf
   * @param {string} latex
   * @param {import('@cortex-js/compute-engine').MathJsonExpression} json
   * @returns {boolean} Whether the mathfield value was rewritten
   */
  function insertMissingValuePlaceholders(mf, latex, json) {
    const items = collectMathJSONParseErrors(json);
    const insertAt = new Set();
    for (const { sourceOffsets } of items) {
      if (!sourceOffsets || sourceOffsets[0] !== sourceOffsets[1]) continue;
      const offset = sourceOffsets[0];
      // Missing values point just past the empty group's closing brace.
      if (latex.slice(offset - 2, offset) !== '{}') continue;
      // Never fill a placeholder's own (empty) braces.
      if (latex.slice(0, offset - 2).endsWith('\\placeholder')) continue;
      insertAt.add(offset - 1);
    }
    if (insertAt.size === 0) return false;

    let value = latex;
    for (const index of [...insertAt].sort((a, b) => b - a)) {
      value = `${value.slice(0, index)}#?${value.slice(index)}`;
    }
    // Replace through the editing pipeline: programmatically setting a value
    // that contains empty groups can leave content behind that later value
    // updates cannot replace, while the editing commands handle it correctly.
    // The `#?` token inserts a placeholder atom, matching how the keyboard
    // and menu templates create them.
    mf.executeCommand('deleteAll');
    mf.insert(value, { silenceNotifications: true });
    return true;
  }

  /**
   * Initialize a <math-field> element with custom settings for <pl-symbolic-input>
   *
   * @param {string} name Name of the element to look up the tag
   */
  // @ts-expect-error - Window assignment
  window.PLSymbolicInput = function (name) {
    const mf = /** @type {import('mathlive').MathfieldElement} */ (
      document.getElementById('symbolic-input-' + name)
    );
    const clientErrorEl = document.getElementById(`pl-symbolic-input-client-error-${name}`);

    // Always keep basic right-click items and append to other menu items
    const standardMenuItems = new Set(['cut', 'copy', 'paste', 'select-all']);
    const endMenuItems = mf.menuItems.filter(
      (item) => 'id' in item && typeof item.id === 'string' && standardMenuItems.has(item.id),
    );

    // If the allow-trig / allow-sets attributes are set, add matching shortcuts to the virtual keyboard
    const allowTrig = mf.getAttribute('allow-trig');
    const allowSets = mf.getAttribute('allow-sets');
    // Swap virtual keyboard labels based on display settings
    const logAsLn = mf.getAttribute('log-as-ln');
    const imaginaryUnit = mf.getAttribute('imaginary-unit') ?? 'i';

    const signKey = {
      class: 'small',
      latex: '\\mathrm{sign}',
      insert: '\\operatorname{sign}\\left({#0}\\right)',
    };

    /**
     * A key that is only present if `allowSets` is enabled
     * @template {unknown} K
     * @param {K} key The key to conditionally include
     */
    const onlyIfSets = (key) => (allowSets ? [key] : []);

    mf.menuItems = [
      {
        id: 'fraction',
        label: () => '<span class="ML__insert-template"><sup>x</sup>&frasl;<sub>y</sub></span>',
        onMenuSelect: () => mf.insert('\\frac{#@}{#?}'),
      },
      {
        id: 'power',
        label: () => '<span class="ML__insert-template">x<sup>y</sup></span>',
        onMenuSelect: () =>
          // Keep power bases ungrouped so implicit fraction insertion does not detach their superscripts.
          isSelected(mf) ? mf.insert('\\left({#@}\\right)^{#?}') : mf.insert('#@^{#?}'),
      },
      {
        id: 'sqrt',
        label: '√',
        onMenuSelect: () => mf.insert('\\sqrt{#0}'),
      },
      {
        id: 'pi',
        label: 'π',
        onMenuSelect: () => mf.insert('\\pi'),
      },
      {
        id: 'infinity',
        label: '∞',
        onMenuSelect: () => mf.insert('\\infty'),
      },
      { type: 'divider' },
      ...endMenuItems,
    ];

    /** @type {import('mathlive').VirtualKeyboardLayout} */
    const elementKeyboardLayout = {
      label: 'math',
      // When allowSets is enabled, set/interval keys take the place of e, x, y, and
      // sign across these rows; affected keys are reshuffled so the most useful keys
      // stay reachable in the same general region of the keyboard.
      rows: [
        [
          ...onlyIfSets('[separator]'),
          makeShortcutProxy({ class: 'small', latex: '#@^{#?}' }, mf),
          makeShortcutProxy(
            {
              class: 'small',
              latex: '#@^{2}',
              variants: [{ class: 'small', latex: '#@^{3}' }],
            },
            mf,
          ),
          {
            class: 'small',
            latex: '\\frac{#@}{#?}',
            variants: [{ class: 'small', latex: '\\frac{1}{#@}' }],
          },
          '[separator]',
          '7',
          '8',
          '9',
          '+',
          '[separator]',
          allowSets ? makeShortcutProxy({ latex: '\\{ #? \\}', insert: '\\{{#@}\\}' }, mf) : 'e',
          ...onlyIfSets(','),
          '\\infty',
          '\\pi',
        ],
        [
          ...onlyIfSets('[separator]'),
          { class: 'small', latex: '\\sqrt', insert: '\\sqrt{#0}' },
          logAsLn
            ? {
                class: 'small',
                latex: '\\ln',
                insert: '\\operatorname{ln}\\left({#0}\\right)',
              }
            : {
                class: 'small',
                latex: '\\log',
                insert: '\\operatorname{log}\\left({#0}\\right)',
              },
          { class: 'small', latex: '!' },
          '[separator]',
          '4',
          '5',
          '6',
          '-',
          '[separator]',
          allowSets ? '[' : 'x',
          allowSets ? ']' : 'y',
          ...onlyIfSets(makeShortcutProxy({ latex: '\\cup', key: 'U' }, mf)),
          imaginaryUnit,
        ],
        [
          ...onlyIfSets('[separator]'),
          { class: 'small', latex: '|#0|', insert: '|{#0}|' },
          { class: 'small', latex: '\\min', insert: '\\operatorname{min}\\left({#0}\\right)' },
          { class: 'small', latex: '\\max', insert: '\\operatorname{max}\\left({#0}\\right)' },
          '[separator]',
          '1',
          '2',
          '3',
          makeShortcutProxy(
            {
              latex: '\\times',
              insert: '{#@}\\cdot',
            },
            mf,
          ),
          '[separator]',
          '(',
          ')',
          ...onlyIfSets(makeShortcutProxy({ latex: '\\cap', key: '&' }, mf)),
          allowSets ? 'x' : signKey,
        ],
        [
          ...onlyIfSets('[separator]'),
          allowTrig
            ? {
                class: 'small',
                latex: '\\sin',

                insert: '\\operatorname{sin}\\left({#0}\\right)',
                variants: [
                  {
                    class: 'small',
                    latex: '\\csc',
                    insert: '\\operatorname{csc}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\arcsin',
                    insert: '\\operatorname{arcsin}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{sinh}',
                    insert: '\\operatorname{sinh}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{asinh}',
                    insert: '\\operatorname{asinh}\\left({#0}\\right)',
                  },
                ],
              }
            : '[separator]',
          allowTrig
            ? {
                class: 'small',
                latex: '\\cos',
                insert: '\\operatorname{cos}\\left({#0}\\right)',
                variants: [
                  {
                    class: 'small',
                    latex: '\\sec',
                    insert: '\\operatorname{sec}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\arccos',
                    insert: '\\operatorname{arccos}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{cosh}',
                    insert: '\\operatorname{cosh}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{acosh}',
                    insert: '\\operatorname{acosh}\\left({#0}\\right)',
                  },
                ],
              }
            : '[separator]',
          allowTrig
            ? {
                class: 'small',
                latex: '\\tan',
                insert: '\\operatorname{tan}\\left({#0}\\right)',
                variants: [
                  {
                    class: 'small',
                    latex: '\\cot',
                    insert: '\\operatorname{cot}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\arctan',
                    insert: '\\operatorname{arctan}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{tanh}',
                    insert: '\\operatorname{tanh}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{atanh}',
                    insert: '\\operatorname{atanh}\\left({#0}\\right)',
                  },
                  {
                    class: 'small',
                    latex: '\\mathrm{arctan2}',
                    insert: '\\operatorname{arctan2}\\left({#0}\\right)',
                  },
                ],
              }
            : '[separator]',
          '[separator]',
          { latex: '0', width: 2 },
          '.',
          '/',
          '[separator]',
          { class: 'small hide-shift', label: '[left]' },
          { class: 'small hide-shift', label: '[right]' },
          { class: 'small hide-shift ', label: '[backspace]', shift: undefined, width: 1 },
          ...onlyIfSets(signKey), // sign shifted from above
        ],
      ],
    };

    const updateKeyboardLayout = () => {
      window.mathVirtualKeyboard.layouts = [elementKeyboardLayout, ...defaultKeyboardLayouts];
    };

    mf.addEventListener('focus', updateKeyboardLayout);
    mf.addEventListener('selection-change', updateKeyboardLayout);

    // An absent value means no saved answer; an empty value is a saved blank answer.
    const submittedLatex = $('#symbolic-input-latex-' + name).attr('value');

    setUpSymbolicInputMacros(mf);

    if (submittedLatex !== undefined) {
      mf.value = submittedLatex;
    } else if (mf.dataset.initialValue !== undefined) {
      // ASCIIMath uses ^ for powers; ** is Python's equivalent notation.
      mf.setValue(mf.dataset.initialValue.replaceAll('**', '^'), { format: 'ascii-math' });
    }

    // Disable auto-complete suggestions for macros
    mf.popoverPolicy = 'off';

    const placeholderText = mf.dataset.placeholderText;
    mf.setAttribute('placeholder', `\\text{${placeholderText}}`);

    // Set up sync between input box and hidden submission data inputs
    const updateSubmissionData = function () {
      const latex = mf.getValue('latex-unstyled');
      $('#symbolic-input-sub-' + name).val(mf.getValue('plain-text'));
      $('#symbolic-input-latex-' + name).val(latex.trim() === '' ? '' : latex);

      // Use the custom syntax parser with the same settings
      const ls = createSyntax(mf);
      const json = parseLatex(ls, latex);
      $('#symbolic-input-json-' + name).val(JSON.stringify(json));

      // The student is editing again: clear any error feedback from the last
      // blur so they aren't distracted while constructing their answer. The
      // expression is re-validated at the next blur. Only clear if the value
      // actually changed: placeholder normalization on blur emits a deferred
      // input event for the very value the feedback was rendered for.
      if (
        mf.dataset.clientParseError === 'true' &&
        errorPromptState.get(/** @type {HTMLElement} */ (mf))?.value !== latex
      ) {
        clearClientParseError(/** @type {HTMLElement} */ (mf), clientErrorEl);
      }
      return json;
    };

    updateSubmissionData();
    mf.addEventListener('input', (event) => {
      updateSubmissionData();
      if (mf.dataset.clientParseError === 'true') return;
      // History and rich paste can import error colors without a live prompt.
      // MathLive reports plain LaTeX paste as insertText and uses data for the type in Safari.
      const { inputType, data } = /** @type {InputEvent} */ (event);
      if (
        ['historyUndo', 'historyRedo', 'insertFromPaste'].includes(inputType || data || '') ||
        data?.includes(sourceErrorColor)
      ) {
        const styled = mf.getValue('latex');
        if (styled.includes(sourceErrorColor)) clearErrorColors(mf, styled);
      }
    });
    // Refresh before the unload tracker snapshots the submitted form in the bubbling phase.
    mf.closest('form')?.addEventListener('submit', updateSubmissionData, { capture: true });

    // Students find error feedback while typing distracting, so parse errors
    // are only reported when the field loses focus, and are cleared again as
    // soon as the student resumes editing. Validation never blocks submission:
    // both "Save only" and "Save & Grade" always submit, and the server
    // reports any remaining errors on the submission itself.
    mf.addEventListener('blur', () => {
      const latex = mf.getValue('latex-unstyled');
      let json = parseLatex(createSyntax(mf), latex);
      if (insertMissingValuePlaceholders(mf, latex, json)) json = updateSubmissionData();
      syncClientParseError(/** @type {HTMLElement} */ (mf), clientErrorEl, json);
    });
    mf.addEventListener('selection-change', () =>
      updateActiveErrorPrompt(/** @type {HTMLElement} */ (mf)),
    );
    // selection-change fires during the focus transition, before the field
    // reports having focus; refresh once focus settles so the caret's error
    // prompt is emphasized immediately.
    mf.addEventListener('focus', () => updateActiveErrorPrompt(/** @type {HTMLElement} */ (mf)));

    // Disable access to manual "\" macro mode
    mf.addEventListener(
      'keydown',
      (ev) => {
        if (ev.key === '\\') {
          ev.preventDefault();
          mf.executeCommand(['insert', '\\backslash']);
        } else if (unicodeMultiplicationKeys.has(ev.key)) {
          // MathLive would insert these as \bullet, \textbullet, or \ast, which are
          // not submitted as multiplication. Treat them like the "×" keyboard key.
          ev.preventDefault();
          mf.executeCommand(['insert', '{#@}\\cdot']);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
        }
      },
      { capture: true },
    );

    // We can't attach custom CSS with `pl-symbolic-input.css` to points other than ::part from the main page since it lives inside a shadow DOM
    const customCSS = new CSSStyleSheet();
    customCSS.replaceSync(`
    .ML__content-placeholder .ML__text {
      background: inherit;
    }
    /* Missing-value highlights apply a background color to placeholder atoms
       (the only style MathLive supports on them). Suppress the solid fill and
       color the placeholder glyph itself instead, so a missing value renders
       as a red outlined square rather than a filled box. */
    .ML__bg::before {
      background: transparent !important;
    }
    .ML__bg {
      color: var(--bg-color);
    }
    @media (pointer: coarse) {
      .ML__virtual-keyboard-toggle {
        min-width: 0px;
        min-height: 0px;
      }
    }
    `);
    mf.shadowRoot?.adoptedStyleSheets.push(customCSS);
  };

  /**
   * Initialize the <math-field> element used to represent parse errors.
   * This element is read-only and only needs to be updated with the set of allowed function names for display
   *
   * @param {string} uuid UUID of the element to look up the tag (used instead of name since there might be multiple submissions per element)
   */
  // @ts-expect-error - Window assignment
  window.PLSymbolicInputParseError = function (uuid) {
    const mf = /** @type {import('mathlive').MathfieldElement} */ (
      document.getElementById(`symbolic-input-parse-error-${uuid}`)
    );
    if (!mf) {
      throw new Error(
        `Element 'symbolic-input-parse-error-${uuid}' is required but not found in the DOM.`,
      );
    }
    setUpSymbolicInputMacros(mf);
  };

  /**
   * Initialize the <math-field> element used to represent raw parsed submissions.
   * This element is read-only and only needs to be updated with the set of allowed function names for display
   *
   * @param {string} uuid UUID of the element to look up the tag (used instead of name since there might be multiple submissions per element)
   */
  // @ts-expect-error - Window assignment
  window.PLSymbolicInputPopover = function (uuid) {
    // Wait for popover to appear
    $(document).on('shown.bs.popover', `#pl-symbolic-input-${uuid}-button`, function () {
      const mf = /** @type {import('mathlive').MathfieldElement} */ (
        document.getElementById(`symbolic-input-popover-${uuid}`)
      );
      if (!mf) {
        throw new Error(
          `Element 'symbolic-input-popover-${uuid}' is required but not found in the DOM.`,
        );
      }
      setUpSymbolicInputMacros(mf);
    });
  };

  /**
   * Initialize list of allowed function names for a <math-field> element. The list is filled with default
   * functions and those specified in the custom-functions attribute. Each allowed function is added as a
   *  "macro" to automatically replace individual letters with well-formatted, atomic function name blocks.
   *
   * @param {import('mathlive').MathfieldElement} mf The <math-field> element to initialize
   */
  function setUpSymbolicInputMacros(mf) {
    const additionalFunctions = mf.getAttribute('custom-functions')?.split(',') ?? [];
    const allowTrig = mf.getAttribute('allow-trig');
    const allowSets = mf.getAttribute('allow-sets');

    const customFunctions = new Set(additionalFunctions.concat([...defaultFunctions]));

    /** @type {Record<string, string>} */
    const macros = {};
    customFunctions.forEach((fun) => (macros[fun] = `\\operatorname{${fun}}`));
    greekLettersToUnicode.forEach(
      ([letter, unicode]) => (macros[letter] = String.fromCodePoint(Number.parseInt(unicode, 16))),
    );

    /**
     * Additional shortcuts for instant replacement inside the pl-symbolic-input box
     * @type {import('mathlive').InlineShortcutDefinitions}
     */
    const inlineShortcuts = {
      '**': {
        value: '#@^{#?}',
      },
      '^': {
        value: '#@^{#?}',
      },
      '*': {
        value: '{#@}\\cdot',
      },
      '|': {
        value: '|{#0}|',
      },
      sqrt: {
        value: '\\sqrt{#0}',
      },
      pi: {
        value: '\\pi',
      },
      infty: {
        value: '\\infty',
      },
      infinity: {
        value: '\\infty',
      },
      ...Object.fromEntries(
        [...customFunctions].map((f) => [f, { value: `\\operatorname{${f}}` }]),
      ),
      ...Object.fromEntries([...greekLetters].map((l) => [l, { value: `\\${l}` }])),
      ...Object.fromEntries([...greekLettersToUnicode.keys()].map((l) => [l, { value: `\\${l}` }])),
      // Use math-field inlineShortcuts for trig functions if they are allowed, this prevents \sin from being converted to \operatorname{sin} so backend grader can directly recognize it as a trig function
      ...(allowTrig
        ? Object.fromEntries([...trigFunctions].map((f) => [f, mf.inlineShortcuts[f]]))
        : {}),
      ...(allowSets
        ? {
            cup: { value: '{#@} \\cup {#?}' },
            '\\cup': mf.inlineShortcuts.cup,
            U: mf.inlineShortcuts.cup,
            cap: { value: '{#@} \\cap {#?}' },
            '\\cap': mf.inlineShortcuts.cap,
            '&': mf.inlineShortcuts.cap,
          }
        : {}),
    };

    const shortcutProxy = makeShortcutProxy(inlineShortcuts, mf);

    // This replaces the default macros and inline shortcuts
    mf.macros = macros;
    mf.inlineShortcuts = shortcutProxy;
  }
})();
