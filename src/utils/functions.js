/*
Copyright (c) 2025 Outburn Ltd.
Project: Fumifier (part of the FUME open-source initiative)

This file includes and modifies code from JSONata (https://github.com/jsonata-js/jsonata).
JSONata portions: © IBM Corp. 2016–2018, licensed under the MIT License.
See NOTICE and LICENSES/MIT-JSONata.txt for details.

License: See the LICENSE file included with this package for the terms that apply to this distribution.
*/

import utils from './utils.js';
import defineFunction from './defineFunction.js';
import datetime from './datetime.js';
import { attachSourceErrorMetadata, retractDiagnostic } from './diagnostics.js';
import { populateMessage } from './errorCodes.js';

const functions = (() => {

  var isNumeric = utils.isNumeric;
  var isArrayOfStrings = utils.isArrayOfStrings;
  var isArrayOfNumbers = utils.isArrayOfNumbers;
  var createSequence = utils.createSequence;
  var isSequence = utils.isSequence;
  var isFunction = utils.isFunction;
  var isLambda = utils.isLambda;
  var isPromise = utils.isPromise;
  var getFunctionArity = utils.getFunctionArity;
  var deepEquals = utils.isDeepEqual;
  var stringToArray = utils.stringToArray;
  var generateUuid = utils.generateUuid;
  var generateReference = utils.generateReference;

  /**
   * Deterministic string hash to uint32 (djb2 variant with xor), for key->lane mapping and $hash
   * @param {string} str - input string
   * @returns {number} unsigned 32-bit hash
   */
  function _hashString(str) {
    var h = 5381 >>> 0;
    for (var ci = 0; ci < str.length; ci++) {
      var c = str.charCodeAt(ci);
      h = (((h << 5) + h) ^ c) >>> 0; // h * 33 xor c
    }
    return h >>> 0; // ensure unsigned 32-bit
  }

  /**
   * Stable stringify: sorts object keys recursively for deterministic representation
   * @param {*} value - any JSON-like value
   * @returns {string} stable serialized form
   */
  function _stableStringify(value) {
    if (value === null) return 'null';
    var t = typeof value;
    if (t === 'string') return JSON.stringify(value); // include quotes to disambiguate
    if (t === 'number' || t === 'boolean') return JSON.stringify(value);
    if (Array.isArray(value)) {
      var parts = new Array(value.length);
      for (var i = 0; i < value.length; i++) {
        parts[i] = _stableStringify(value[i]);
      }
      return '[' + parts.join(',') + ']';
    }
    if (isFunction(value)) {
      var name = value.name || 'anonymous';
      return '{"$func":' + JSON.stringify(name) + '}';
    }
    if (t === 'object') {
      var keys = Object.keys(value).sort();
      var pairs = new Array(keys.length);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        pairs[k] = JSON.stringify(key) + ':' + _stableStringify(value[key]);
      }
      return '{' + pairs.join(',') + '}';
    }
    return JSON.stringify(String(value));
  }

  /**
   * Build a deterministic, type-tagged cache key for memoized arguments.
   * Rejects functions and symbols anywhere in the value tree.
   * @param {*} value - Value to serialize for memoization.
   * @returns {string} Stable memoization key.
   */
  function _stableMemoizeKey(value) {
    if (typeof value === 'undefined') return 'u';
    if (value === null) return 'l:null';

    var type = typeof value;
    if (type === 'string') return 's:' + JSON.stringify(value);
    if (type === 'number') {
      if (Number.isNaN(value)) return 'n:NaN';
      if (value === Infinity) return 'n:Infinity';
      if (value === -Infinity) return 'n:-Infinity';
      if (Object.is(value, -0)) return 'n:-0';
      return 'n:' + JSON.stringify(value);
    }
    if (type === 'boolean') return 'b:' + JSON.stringify(value);
    if (type === 'bigint') return 'g:' + String(value);
    if (type === 'symbol' || isFunction(value)) {
      throw {
        code: 'D3142',
        stack: (new Error()).stack,
        value: type === 'symbol' ? String(value) : '$function'
      };
    }

    if (Array.isArray(value)) {
      var arrayParts = new Array(value.length);
      for (var i = 0; i < value.length; i++) {
        arrayParts[i] = _stableMemoizeKey(value[i]);
      }
      return 'a:[' + arrayParts.join(',') + ']';
    }

    if (type === 'object') {
      var keys = Object.keys(value).sort();
      var objectParts = new Array(keys.length);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        objectParts[k] = JSON.stringify(key) + ':' + _stableMemoizeKey(value[key]);
      }
      return 'o:{' + objectParts.join(',') + '}';
    }

    return type + ':' + JSON.stringify(String(value));
  }

  /**
   * Reduce an error to the safe public fields exposed by $safe().
   * @param {*} error - Original thrown or rejected value.
   * @returns {Object} Sanitized error summary.
   */
  function sanitizeSafeError(error) {
    var result = {};
    if (error && typeof error === 'object') {
      var explicitSourceMessage = typeof error.sourceMessage === 'string' ? error.sourceMessage : undefined;
      var explicitSourceErrorCode = typeof error.sourceErrorCode === 'string' ? error.sourceErrorCode : undefined;

      if (typeof error.code === 'string' && (typeof error.message !== 'string' || error.message.length === 0)) {
        try {
          populateMessage(error);
        } catch (_) {
          // Ignore message population failures and fall back to raw fields below.
        }
      }

      if (typeof error.code === 'string') result.code = error.code;
      if (typeof error.message === 'string') result.message = error.message;
      attachSourceErrorMetadata(result, error.sourceError || error);
      if (typeof explicitSourceMessage === 'string') result.sourceMessage = explicitSourceMessage;
      if (typeof explicitSourceErrorCode === 'string') result.sourceErrorCode = explicitSourceErrorCode;
    } else {
      result.message = String(error);
    }

    return result;
  }

  /**
   * Normalize HOF collection input so undefined becomes an empty sequence and
   * singleton values become a one-item sequence.
   * @param {*} arr - Raw collection input.
   * @returns {Array} Normalized collection value.
   */
  function normalizeCollectionInput(arr) {
    if (typeof arr === 'undefined') {
      return createSequence();
    }

    if (!Array.isArray(arr)) {
      return createSequence(arr);
    }

    return arr;
  }

  /**
   * Invoke either a native JavaScript function or a fumifier function wrapper.
   * @param {*} func - Callable value to invoke.
   * @param {Object} self - Invocation context.
   * @param {Array} args - Positional arguments.
   * @returns {Promise<*>} Callable result.
   */
  async function invokeCallable(func, self, args) {
    var result;

    if (func && func._fumifier_function === true && typeof func.implementation === 'function') {
      var validatedArgs = args;
      if (func.signature && typeof func.signature.validate === 'function') {
        var validationContext = self && typeof self === 'object' && Object.prototype.hasOwnProperty.call(self, 'input') ? self.input : self;
        validatedArgs = func.signature.validate(args, validationContext);
      }
      result = func.implementation.apply(self, validatedArgs);
    } else {
      result = func.apply(self, args);
    }

    if (isPromise(result)) {
      result = await result;
    }

    return result;
  }

  /**
     * Sum function
     * @param {Object} args - Arguments
     * @returns {number} Total value of arguments
     */
  function sum(args) {
    // undefined inputs always return undefined
    if (typeof args === 'undefined') {
      return undefined;
    }

    var total = 0;
    args.forEach(function (num) {
      total += num;
    });
    return total;
  }

  /**
     * Count function
     * @param {Object} args - Arguments
     * @returns {number} Number of elements in the array
     */
  function count(args) {
    // undefined inputs always return undefined
    if (typeof args === 'undefined') {
      return 0;
    }

    return args.length;
  }

  /**
     * Max function
     * @param {Object} args - Arguments
     * @returns {number} Max element in the array
     */
  function max(args) {
    // undefined inputs always return undefined
    if (typeof args === 'undefined' || args.length === 0) {
      return undefined;
    }

    return Math.max.apply(Math, args);
  }

  /**
     * Min function
     * @param {Object} args - Arguments
     * @returns {number} Min element in the array
     */
  function min(args) {
    // undefined inputs always return undefined
    if (typeof args === 'undefined' || args.length === 0) {
      return undefined;
    }

    return Math.min.apply(Math, args);
  }

  /**
     * Average function
     * @param {Object} args - Arguments
     * @returns {number} Average element in the array
     */
  function average(args) {
    // undefined inputs always return undefined
    if (typeof args === 'undefined' || args.length === 0) {
      return undefined;
    }

    var total = 0;
    args.forEach(function (num) {
      total += num;
    });
    return total / args.length;
  }

  /**
     * Stringify arguments
     * @param {Object} arg - Arguments
     * @param {boolean} [prettify] - Pretty print the result
     * @returns {String} String from arguments
     */
  function string(arg, prettify = false) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    var str;

    if (typeof arg === 'string') {
      // already a string
      str = arg;
    } else if (isFunction(arg)) {
      // functions (built-in and lambda convert to empty string
      str = '';
    } else if (typeof arg === 'number' && !isFinite(arg)) {
      throw {
        code: "D3001",
        value: arg,
        stack: (new Error()).stack
      };
    } else {
      var space = prettify ? 2 : 0;
      if(Array.isArray(arg) && arg.outerWrapper) {
        arg = arg[0];
      }
      str = JSON.stringify(arg, function (key, val) {
        if (typeof val !== 'undefined' && val !== null && isNumeric(val)) {
          return val.toPrecision && !Number.isInteger(val) ? Number(val.toPrecision(15)) : val;
        }
        return val && isFunction(val) ? '' : val;
      }, space);
    }
    return str;
  }

  /**
     * Stringify arguments (always applies JSON.stringify, even for string inputs)
     * @param {Object} arg - Arguments
     * @param {boolean} [prettify] - Pretty print the result
     * @returns {String} String from arguments
     */
  function stringify(arg, prettify = false) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    var str;

    if (isFunction(arg)) {
      // functions (built-in and lambda convert to empty string
      str = '';
    } else if (typeof arg === 'number' && !isFinite(arg)) {
      throw {
        code: "D3001",
        value: arg,
        stack: (new Error()).stack
      };
    } else {
      var space = prettify ? 2 : 0;
      if(Array.isArray(arg) && arg.outerWrapper) {
        arg = arg[0];
      }
      str = JSON.stringify(arg, function (key, val) {
        if (typeof val !== 'undefined' && val !== null && isNumeric(val)) {
          return val.toPrecision && !Number.isInteger(val) ? Number(val.toPrecision(15)) : val;
        }
        return val && isFunction(val) ? '' : val;
      }, space);
    }
    return str;
  }

  /**
     * Create substring based on character number and length
     * @param {String} str - String to evaluate
     * @param {Integer} start - Character number to start substring
     * @param {Integer} [length] - Number of characters in substring
     * @returns {string|*} Substring
     */
  function substring(str, start, length) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    var strArray = stringToArray(str);
    var strLength = strArray.length;

    if (strLength + start < 0) {
      start = 0;
    }

    if (typeof length !== 'undefined') {
      if (length <= 0) {
        return '';
      }
      var end = start >= 0 ? start + length : strLength + start + length;
      return strArray.slice(start, end).join('');
    }

    return strArray.slice(start).join('');
  }

  /**
     * Create substring up until a character
     * @param {String} str - String to evaluate
     * @param {String} chars - Character to define substring boundary
     * @returns {*} Substring
     */
  function substringBefore(str, chars) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    var pos = str.indexOf(chars);
    if (pos > -1) {
      // NOTE:
      // Original JSONata code used str.substr(...) which is deprecated.
      // Replaced with str.slice(...) to remove the deprecation warning
      return str.slice(0, pos);
    } else {
      return str;
    }
  }

  /**
     * Create substring after a character
     * @param {String} str - String to evaluate
     * @param {String} chars - Character to define substring boundary
     * @returns {*} Substring
     */
  function substringAfter(str, chars) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    var pos = str.indexOf(chars);
    if (pos > -1) {
      // NOTE:
      // Original JSONata code used str.substr(...) which is deprecated.
      // Replaced with str.slice(...) to remove the deprecation warning
      return str.slice(pos + chars.length);
    } else {
      return str;
    }
  }

  /**
     * Check if a string begins with a string
     * @param {String} str - string to check
     * @param {String} startStr - beginning
     * @returns {Boolean} - true if str begins with startStr
     */
  function startsWith(str, startStr) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }
    return str.startsWith(startStr);
  }

  /**
     * Check if a string ends with a string
     * @param {String} str - string to check
     * @param {String} endStr - ending
     * @returns {Boolean} - true if str ends with startStr
     */
  function endsWith(str, endStr) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }
    return str.endsWith(endStr);
  }

  /**
     * Tests if the str matches the given regex pattern (FHIRPath-style)
     * @param {String} str - string to test
     * @param {String} regex - regex pattern as a string
     * @param {Array} [flags] - optional array of flags: 'i' (case-insensitive), 'm' (multiline), 'full' (full match)
     * @returns {Boolean|undefined} - true if str matches regex, undefined for invalid inputs
     */
  function matches(str, regex, flags) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // If regex is empty string, return undefined per FHIRPath spec
    if (typeof regex === 'undefined' || regex === '') {
      return undefined;
    }

    // If input is empty string, return undefined per FHIRPath spec
    if (str === '') {
      return undefined;
    }

    try {
      // Parse flags
      var jsFlags = '';
      var useFullMatch = false;

      if (Array.isArray(flags)) {
        for (var i = 0; i < flags.length; i++) {
          var flag = flags[i];
          if (flag === 'i') {
            jsFlags += 'i';
          } else if (flag === 'm') {
            jsFlags += 'm';
          } else if (flag === 'full') {
            useFullMatch = true;
          }
        }
      }

      // For 'full' flag, wrap regex with ^ and $ if not already present
      var finalRegex = regex;
      if (useFullMatch) {
        if (!regex.startsWith('^')) {
          finalRegex = '^' + finalRegex;
        }
        if (!regex.endsWith('$')) {
          finalRegex = finalRegex + '$';
        }
      }

      var regexObj = new RegExp(finalRegex, jsFlags);
      return regexObj.test(str);

    } catch (error) {
      // Invalid regex - throw appropriate error
      throw {
        code: "D3500",
        stack: (new Error()).stack,
        value: regex
      };
    }
  }

  /**
   * Check if a value is empty using recursive deep inspection
   * @param {*} value - Value to check for emptiness (optional, uses context if not provided)
   * @returns {boolean} true if value is empty, false otherwise
   */
  function isEmpty(value) {
    // Handle undefined - considered empty
    if (typeof value === 'undefined') {
      return true;
    }

    // Handle null - considered empty
    if (value === null) {
      return true;
    }

    // Handle strings - empty or whitespace-only strings are empty
    if (typeof value === 'string') {
      return value.trim().length === 0;
    }

    // Handle numbers - all numbers including zero are considered values (non-empty)
    if (typeof value === 'number') {
      return false;
    }

    // Handle booleans - all booleans are considered values (non-empty)
    if (typeof value === 'boolean') {
      return false;
    }

    // Handle functions - considered non-empty values
    if (isFunction(value)) {
      return false;
    }

    // Handle arrays
    if (Array.isArray(value)) {
      // Empty array is empty
      if (value.length === 0) {
        return true;
      }
      // Array is empty if all elements are empty
      return value.every(item => isEmpty(item));
    }

    // Handle objects
    if (typeof value === 'object') {
      var keys = Object.keys(value);
      // Empty object is empty
      if (keys.length === 0) {
        return true;
      }
      // Object is empty if all values are empty
      return keys.every(key => isEmpty(value[key]));
    }

    // All other values are non-empty
    return false;
  }

  /**
     * Lowercase a string
     * @param {String} str - String to evaluate
     * @returns {string} Lowercase string
     */
  function lowercase(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    return str.toLowerCase();
  }

  /**
     * Uppercase a string
     * @param {String} str - String to evaluate
     * @returns {string} Uppercase string
     */
  function uppercase(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    return str.toUpperCase();
  }

  /**
     * length of a string
     * @param {String} str - string
     * @returns {Number} The number of characters in the string
     */
  function length(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    return stringToArray(str).length;
  }

  /**
     * Normalize and trim whitespace within a string
     * @param {string} str - string to be trimmed
     * @returns {string} - trimmed string
     */
  function trim(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // normalize whitespace
    var result = str.replace(/[ \t\n\r]+/gm, ' ');
    if (result.charAt(0) === ' ') {
      // strip leading space
      result = result.substring(1);
    }
    if (result.charAt(result.length - 1) === ' ') {
      // strip trailing space
      result = result.substring(0, result.length - 1);
    }
    return result;
  }

  /**
     * Pad a string to a minimum width by adding characters to the start or end
     * @param {string} str - string to be padded
     * @param {number} width - the minimum width; +ve pads to the right, -ve pads to the left
     * @param {string} [char] - the pad character(s); defaults to ' '
     * @returns {string} - padded string
     */
  function pad(str, width, char) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    if (typeof char === 'undefined' || char.length === 0) {
      char = ' ';
    }

    var result;
    width = Math.trunc(width);
    var padLength = Math.abs(width) - length(str);
    if (padLength > 0) {
      var padding = (new Array(padLength + 1)).join(char);
      if (char.length > 1) {
        padding = substring(padding, 0, padLength);
      }
      if (width > 0) {
        result = str + padding;
      } else {
        result = padding + str;
      }
    } else {
      result = str;
    }
    return result;
  }

  /**
     * Evaluate the matcher function against the str arg
     *
     * @param {*} matcher - matching function (native or lambda)
     * @param {string} str - the string to match against
     * @returns {object} - structure that represents the match(es)
     */
  async function evaluateMatcher(matcher, str) {
    var result = matcher.apply(this, [str]);
    if(isPromise(result)) {
      result = await result;
    }
    if(result && !(typeof result.start === 'number' || result.end === 'number' || Array.isArray(result.groups) || isFunction(result.next))) {
      // the matcher function didn't return the correct structure
      throw {
        code: "T1010",
        stack: (new Error()).stack,
      };
    }
    return result;
  }

  /**
     * Tests if the str contains the token
     * @param {String} str - string to test
     * @param {String} token - substring or regex to find
     * @returns {Boolean} - true if str contains token
     */
  async function contains(str, token) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    var result;

    if (typeof token === 'string') {
      result = (str.indexOf(token) !== -1);
    } else {
      var matches = await evaluateMatcher(token, str);
      result = (typeof matches !== 'undefined');
    }

    return result;
  }

  /**
     * Match a string with a regex returning an array of object containing details of each match
     * @param {String} str - string
     * @param {String} regex - the regex applied to the string
     * @param {Integer} [limit] - max number of matches to return
     * @returns {Array} The array of match objects
     */
  async function match(str, regex, limit) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // limit, if specified, must be a non-negative number
    if (limit < 0) {
      throw {
        stack: (new Error()).stack,
        value: limit,
        code: 'D3040',
        index: 3
      };
    }

    var result = createSequence();

    if (typeof limit === 'undefined' || limit > 0) {
      var count = 0;
      var matches = await evaluateMatcher(regex, str);
      if (typeof matches !== 'undefined') {
        while (typeof matches !== 'undefined' && (typeof limit === 'undefined' || count < limit)) {
          result.push({
            match: matches.match,
            index: matches.start,
            groups: matches.groups
          });
          matches = await evaluateMatcher(matches.next);
          count++;
        }
      }
    }

    return result;
  }

  /**
     * Match a string with a regex returning an array of object containing details of each match
     * @param {String} str - string
     * @param {String} pattern - the substring/regex applied to the string
     * @param {String} replacement - text to replace the matched substrings
     * @param {Integer} [limit] - max number of matches to return
     * @returns {Array} The array of match objects
     */
  async function replace(str, pattern, replacement, limit) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    var self = this;

    // pattern cannot be an empty string
    if (pattern === '') {
      throw {
        code: "D3010",
        stack: (new Error()).stack,
        value: pattern,
        index: 2
      };
    }

    // limit, if specified, must be a non-negative number
    if (limit < 0) {
      throw {
        code: "D3011",
        stack: (new Error()).stack,
        value: limit,
        index: 4
      };
    }

    var replacer;
    if (typeof replacement === 'string') {
      replacer = function (regexMatch) {
        var substitute = '';
        // scan forward, copying the replacement text into the substitute string
        // and replace any occurrence of $n with the values matched by the regex
        var position = 0;
        var index = replacement.indexOf('$', position);
        while (index !== -1 && position < replacement.length) {
          substitute += replacement.substring(position, index);
          position = index + 1;
          var dollarVal = replacement.charAt(position);
          if (dollarVal === '$') {
            // literal $
            substitute += '$';
            position++;
          } else if (dollarVal === '0') {
            substitute += regexMatch.match;
            position++;
          } else {
            var maxDigits;
            if (regexMatch.groups.length === 0) {
              // no sub-matches; any $ followed by a digit will be replaced by an empty string
              maxDigits = 1;
            } else {
              // max number of digits to parse following the $
              maxDigits = Math.floor(Math.log(regexMatch.groups.length) * Math.LOG10E) + 1;
            }
            index = parseInt(replacement.substring(position, position + maxDigits), 10);
            if (maxDigits > 1 && index > regexMatch.groups.length) {
              index = parseInt(replacement.substring(position, position + maxDigits - 1), 10);
            }
            if (!isNaN(index)) {
              if (regexMatch.groups.length > 0) {
                var submatch = regexMatch.groups[index - 1];
                if (typeof submatch !== 'undefined') {
                  substitute += submatch;
                }
              }
              position += index.toString().length;
            } else {
              // not a capture group, treat the $ as literal
              substitute += '$';
            }
          }
          index = replacement.indexOf('$', position);
        }
        substitute += replacement.substring(position);
        return substitute;
      };
    } else {
      replacer = replacement;
    }

    var result = '';
    var position = 0;

    if (typeof limit === 'undefined' || limit > 0) {
      var count = 0;
      if (typeof pattern === 'string') {
        var index = str.indexOf(pattern, position);
        while (index !== -1 && (typeof limit === 'undefined' || count < limit)) {
          result += str.substring(position, index);
          result += replacement;
          position = index + pattern.length;
          count++;
          index = str.indexOf(pattern, position);
        }
        result += str.substring(position);
      } else {
        var matches = await evaluateMatcher(pattern, str);
        if (typeof matches !== 'undefined') {
          while (typeof matches !== 'undefined' && (typeof limit === 'undefined' || count < limit)) {
            result += str.substring(position, matches.start);
            var replacedWith = replacer.apply(self, [matches]);
            if (isPromise(replacedWith)) {
              replacedWith = await replacedWith;
            }
            // check replacedWith is a string
            if (typeof replacedWith === 'string') {
              result += replacedWith;
            } else {
              // not a string - throw error
              throw {
                code: "D3012",
                stack: (new Error()).stack,
                value: replacedWith
              };
            }
            position = matches.start + matches.match.length;
            count++;
            matches = await evaluateMatcher(matches.next);
          }
          result += str.substring(position);
        } else {
          result = str;
        }
      }
    } else {
      result = str;
    }

    return result;
  }

  /**
     * Base64 encode a string
     * @param {String} str - string
     * @returns {String} Base 64 encoding of the binary data
     */
  function base64encode(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    return Buffer.from(str).toString('base64');
  }

  /**
     * Base64 decode a string
     * @param {String} str - string
     * @returns {String} Base 64 encoding of the binary data
     */
  function base64decode(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    return Buffer.from(str, 'base64').toString('utf-8');
  }

  /**
     * Encode a string into a component for a url
     * @param {String} str - String to encode
     * @returns {string} Encoded string
     */
  function encodeUrlComponent(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // Catch URIErrors when URI sequence is malformed
    var returnVal;
    try {
      returnVal = encodeURIComponent(str);
    } catch (e) {
      throw {
        code: "D3140",
        stack: (new Error()).stack,
        value: str,
        functionName: "encodeUrlComponent"
      };
    }
    return returnVal;
  }

  /**
     * Encode a string into a url
     * @param {String} str - String to encode
     * @returns {string} Encoded string
     */
  function encodeUrl(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // Catch URIErrors when URI sequence is malformed
    var returnVal;
    try {
      returnVal = encodeURI(str);
    } catch (e) {
      throw {
        code: "D3140",
        stack: (new Error()).stack,
        value: str,
        functionName: "encodeUrl"
      };
    }
    return returnVal;
  }

  /**
     * Decode a string from a component for a url
     * @param {String} str - String to decode
     * @returns {string} Decoded string
     */
  function decodeUrlComponent(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // Catch URIErrors when URI sequence is malformed
    var returnVal;
    try {
      returnVal = decodeURIComponent(str);
    } catch (e) {
      throw {
        code: "D3140",
        stack: (new Error()).stack,
        value: str,
        functionName: "decodeUrlComponent"
      };
    }
    return returnVal;
  }

  /**
     * Decode a string from a url
     * @param {String} str - String to decode
     * @returns {string} Decoded string
     */
  function decodeUrl(str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // Catch URIErrors when URI sequence is malformed
    var returnVal;
    try {
      returnVal = decodeURI(str);
    } catch (e) {
      throw {
        code: "D3140",
        stack: (new Error()).stack,
        value: str,
        functionName: "decodeUrl"
      };
    }
    return returnVal;
  }

  /**
     * Split a string into an array of substrings
     * @param {String} str - string
     * @param {String} separator - the token or regex that splits the string
     * @param {Integer} [limit] - max number of substrings
     * @returns {Array} The array of string
     */
  async function split(str, separator, limit) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') {
      return undefined;
    }

    // limit, if specified, must be a non-negative number
    if (limit < 0) {
      throw {
        code: "D3020",
        stack: (new Error()).stack,
        value: limit,
        index: 3
      };
    }

    var result = [];

    if (typeof limit === 'undefined' || limit > 0) {
      if (typeof separator === 'string') {
        result = str.split(separator, limit);
      } else {
        var count = 0;
        var matches = await evaluateMatcher(separator, str);
        if (typeof matches !== 'undefined') {
          var start = 0;
          while (typeof matches !== 'undefined' && (typeof limit === 'undefined' || count < limit)) {
            result.push(str.substring(start, matches.start));
            start = matches.end;
            matches = await evaluateMatcher(matches.next);
            count++;
          }
          if (typeof limit === 'undefined' || count < limit) {
            result.push(str.substring(start));
          }
        } else {
          result.push(str);
        }
      }
    }

    return result;
  }

  /**
     * Join an array of strings
     * @param {Array} strs - array of string
     * @param {String} [separator] - the token that splits the string
     * @returns {String} The concatenated string
     */
  function join(strs, separator) {
    // undefined inputs always return undefined
    if (typeof strs === 'undefined') {
      return undefined;
    }

    // if separator is not specified, default to empty string
    if (typeof separator === 'undefined') {
      separator = "";
    }

    return strs.join(separator);
  }

  /**
     * Formats a number into a decimal string representation using XPath 3.1 F&O fn:format-number spec
     * @param {number} value - number to format
     * @param {String} picture - picture string definition
     * @param {Object} [options] - override locale defaults
     * @returns {String} The formatted string
     */
  function formatNumber(value, picture, options) {
    // undefined inputs always return undefined
    if (typeof value === 'undefined') {
      return undefined;
    }

    var defaults = {
      "decimal-separator": ".",
      "grouping-separator": ",",
      "exponent-separator": "e",
      "infinity": "Infinity",
      "minus-sign": "-",
      "NaN": "NaN",
      "percent": "%",
      "per-mille": "\u2030",
      "zero-digit": "0",
      "digit": "#",
      "pattern-separator": ";"
    };

    // if `options` is specified, then its entries override defaults
    var properties = defaults;
    if (typeof options !== 'undefined') {
      Object.keys(options).forEach(function (key) {
        properties[key] = options[key];
      });
    }

    var decimalDigitFamily = [];
    var zeroCharCode = properties['zero-digit'].charCodeAt(0);
    for (var ii = zeroCharCode; ii < zeroCharCode + 10; ii++) {
      decimalDigitFamily.push(String.fromCharCode(ii));
    }

    var activeChars = decimalDigitFamily.concat([properties['decimal-separator'], properties['exponent-separator'], properties['grouping-separator'], properties.digit, properties['pattern-separator']]);

    var subPictures = picture.split(properties['pattern-separator']);

    if (subPictures.length > 2) {
      throw {
        code: 'D3080',
        stack: (new Error()).stack
      };
    }

    var splitParts = function (subpicture) {
      var prefix = (function () {
        var ch;
        for (var ii = 0; ii < subpicture.length; ii++) {
          ch = subpicture.charAt(ii);
          if (activeChars.indexOf(ch) !== -1 && ch !== properties['exponent-separator']) {
            return subpicture.substring(0, ii);
          }
        }
      })();
      var suffix = (function () {
        var ch;
        for (var ii = subpicture.length - 1; ii >= 0; ii--) {
          ch = subpicture.charAt(ii);
          if (activeChars.indexOf(ch) !== -1 && ch !== properties['exponent-separator']) {
            return subpicture.substring(ii + 1);
          }
        }
      })();
      var activePart = subpicture.substring(prefix.length, subpicture.length - suffix.length);
      var mantissaPart, exponentPart, integerPart, fractionalPart;
      var exponentPosition = subpicture.indexOf(properties['exponent-separator'], prefix.length);
      if (exponentPosition === -1 || exponentPosition > subpicture.length - suffix.length) {
        mantissaPart = activePart;
        exponentPart = undefined;
      } else {
        mantissaPart = activePart.substring(0, exponentPosition);
        exponentPart = activePart.substring(exponentPosition + 1);
      }
      var decimalPosition = mantissaPart.indexOf(properties['decimal-separator']);
      if (decimalPosition === -1) {
        integerPart = mantissaPart;
        fractionalPart = suffix;
      } else {
        integerPart = mantissaPart.substring(0, decimalPosition);
        fractionalPart = mantissaPart.substring(decimalPosition + 1);
      }
      return {
        prefix: prefix,
        suffix: suffix,
        activePart: activePart,
        mantissaPart: mantissaPart,
        exponentPart: exponentPart,
        integerPart: integerPart,
        fractionalPart: fractionalPart,
        subpicture: subpicture
      };
    };

    // validate the picture string, F&O 4.7.3
    var validate = function (parts) {
      var error;
      var ii;
      var subpicture = parts.subpicture;
      var decimalPos = subpicture.indexOf(properties['decimal-separator']);
      if (decimalPos !== subpicture.lastIndexOf(properties['decimal-separator'])) {
        error = 'D3081';
      }
      if (subpicture.indexOf(properties.percent) !== subpicture.lastIndexOf(properties.percent)) {
        error = 'D3082';
      }
      if (subpicture.indexOf(properties['per-mille']) !== subpicture.lastIndexOf(properties['per-mille'])) {
        error = 'D3083';
      }
      if (subpicture.indexOf(properties.percent) !== -1 && subpicture.indexOf(properties['per-mille']) !== -1) {
        error = 'D3084';
      }
      var valid = false;
      for (ii = 0; ii < parts.mantissaPart.length; ii++) {
        var ch = parts.mantissaPart.charAt(ii);
        if (decimalDigitFamily.indexOf(ch) !== -1 || ch === properties.digit) {
          valid = true;
          break;
        }
      }
      if (!valid) {
        error = 'D3085';
      }
      var charTypes = parts.activePart.split('').map(function (char) {
        return activeChars.indexOf(char) === -1 ? 'p' : 'a';
      }).join('');
      if (charTypes.indexOf('p') !== -1) {
        error = 'D3086';
      }
      if (decimalPos !== -1) {
        if (subpicture.charAt(decimalPos - 1) === properties['grouping-separator'] || subpicture.charAt(decimalPos + 1) === properties['grouping-separator']) {
          error = 'D3087';
        }
      } else if (parts.integerPart.charAt(parts.integerPart.length - 1) === properties['grouping-separator']) {
        error = 'D3088';
      }
      if (subpicture.indexOf(properties['grouping-separator'] + properties['grouping-separator']) !== -1) {
        error = 'D3089';
      }
      var optionalDigitPos = parts.integerPart.indexOf(properties.digit);
      if (optionalDigitPos !== -1 && parts.integerPart.substring(0, optionalDigitPos).split('').filter(function (char) {
        return decimalDigitFamily.indexOf(char) > -1;
      }).length > 0) {
        error = 'D3090';
      }
      optionalDigitPos = parts.fractionalPart.lastIndexOf(properties.digit);
      if (optionalDigitPos !== -1 && parts.fractionalPart.substring(optionalDigitPos).split('').filter(function (char) {
        return decimalDigitFamily.indexOf(char) > -1;
      }).length > 0) {
        error = 'D3091';
      }
      var exponentExists = (typeof parts.exponentPart === 'string');
      if (exponentExists && parts.exponentPart.length > 0 && (subpicture.indexOf(properties.percent) !== -1 || subpicture.indexOf(properties['per-mille']) !== -1)) {
        error = 'D3092';
      }
      if (exponentExists && (parts.exponentPart.length === 0 || parts.exponentPart.split('').filter(function (char) {
        return decimalDigitFamily.indexOf(char) === -1;
      }).length > 0)) {
        error = 'D3093';
      }
      if (error) {
        throw {
          code: error,
          stack: (new Error()).stack
        };
      }
    };

    // analyse the picture string, F&O 4.7.4
    var analyse = function (parts) {
      var getGroupingPositions = function (part, toLeft) {
        var positions = [];
        var groupingPosition = part.indexOf(properties['grouping-separator']);
        while (groupingPosition !== -1) {
          var charsToTheRight = (toLeft ? part.substring(0, groupingPosition) : part.substring(groupingPosition)).split('').filter(function (char) {
            return decimalDigitFamily.indexOf(char) !== -1 || char === properties.digit;
          }).length;
          positions.push(charsToTheRight);
          groupingPosition = parts.integerPart.indexOf(properties['grouping-separator'], groupingPosition + 1);
        }
        return positions;
      };
      var integerPartGroupingPositions = getGroupingPositions(parts.integerPart);
      var regular = function (indexes) {
        // are the grouping positions regular? i.e. same interval between each of them
        if (indexes.length === 0) {
          return 0;
        }
        var gcd = function (a, b) {
          return b === 0 ? a : gcd(b, a % b);
        };
        // find the greatest common divisor of all the positions
        var factor = indexes.reduce(gcd);
        // is every position separated by this divisor? If so, it's regular
        for (var index = 1; index <= indexes.length; index++) {
          if (indexes.indexOf(index * factor) === -1) {
            return 0;
          }
        }
        return factor;
      };

      var regularGrouping = regular(integerPartGroupingPositions);
      var fractionalPartGroupingPositions = getGroupingPositions(parts.fractionalPart, true);

      var minimumIntegerPartSize = parts.integerPart.split('').filter(function (char) {
        return decimalDigitFamily.indexOf(char) !== -1;
      }).length;
      var scalingFactor = minimumIntegerPartSize;

      var fractionalPartArray = parts.fractionalPart.split('');
      var minimumFactionalPartSize = fractionalPartArray.filter(function (char) {
        return decimalDigitFamily.indexOf(char) !== -1;
      }).length;
      var maximumFactionalPartSize = fractionalPartArray.filter(function (char) {
        return decimalDigitFamily.indexOf(char) !== -1 || char === properties.digit;
      }).length;
      var exponentPresent = typeof parts.exponentPart === 'string';
      if (minimumIntegerPartSize === 0 && maximumFactionalPartSize === 0) {
        if (exponentPresent) {
          minimumFactionalPartSize = 1;
          maximumFactionalPartSize = 1;
        } else {
          minimumIntegerPartSize = 1;
        }
      }
      if (exponentPresent && minimumIntegerPartSize === 0 && parts.integerPart.indexOf(properties.digit) !== -1) {
        minimumIntegerPartSize = 1;
      }
      if (minimumIntegerPartSize === 0 && minimumFactionalPartSize === 0) {
        minimumFactionalPartSize = 1;
      }
      var minimumExponentSize = 0;
      if (exponentPresent) {
        minimumExponentSize = parts.exponentPart.split('').filter(function (char) {
          return decimalDigitFamily.indexOf(char) !== -1;
        }).length;
      }

      return {
        integerPartGroupingPositions: integerPartGroupingPositions,
        regularGrouping: regularGrouping,
        minimumIntegerPartSize: minimumIntegerPartSize,
        scalingFactor: scalingFactor,
        prefix: parts.prefix,
        fractionalPartGroupingPositions: fractionalPartGroupingPositions,
        minimumFactionalPartSize: minimumFactionalPartSize,
        maximumFactionalPartSize: maximumFactionalPartSize,
        minimumExponentSize: minimumExponentSize,
        suffix: parts.suffix,
        picture: parts.subpicture
      };
    };

    var parts = subPictures.map(splitParts);
    parts.forEach(validate);

    var variables = parts.map(analyse);

    var minus_sign = properties['minus-sign'];
    var zero_digit = properties['zero-digit'];
    var decimal_separator = properties['decimal-separator'];
    var grouping_separator = properties['grouping-separator'];

    if (variables.length === 1) {
      variables.push(JSON.parse(JSON.stringify(variables[0])));
      variables[1].prefix = minus_sign + variables[1].prefix;
    }

    // TODO cache the result of the analysis

    // format the number
    // bullet 1: TODO: NaN - not sure we'd ever get this in JSON
    var pic;
    // bullet 2:
    if (value >= 0) {
      pic = variables[0];
    } else {
      pic = variables[1];
    }
    var adjustedNumber;
    // bullet 3:
    if (pic.picture.indexOf(properties.percent) !== -1) {
      adjustedNumber = value * 100;
    } else if (pic.picture.indexOf(properties['per-mille']) !== -1) {
      adjustedNumber = value * 1000;
    } else {
      adjustedNumber = value;
    }
    // bullet 4:
    // TODO: infinity - not sure we'd ever get this in JSON
    // bullet 5:
    var mantissa, exponent;
    if (pic.minimumExponentSize === 0) {
      mantissa = adjustedNumber;
    } else {
      // mantissa * 10^exponent = adjustedNumber
      var maxMantissa = Math.pow(10, pic.scalingFactor);
      var minMantissa = Math.pow(10, pic.scalingFactor - 1);
      mantissa = adjustedNumber;
      exponent = 0;
      while (mantissa < minMantissa) {
        mantissa *= 10;
        exponent -= 1;
      }
      while (mantissa > maxMantissa) {
        mantissa /= 10;
        exponent += 1;
      }
    }
    // bullet 6:
    var roundedNumber = round(mantissa, pic.maximumFactionalPartSize);
    // bullet 7:
    var makeString = function (value, dp) {
      var str = Math.abs(value).toFixed(dp);
      if (zero_digit !== '0') {
        str = str.split('').map(function (digit) {
          if (digit >= '0' && digit <= '9') {
            return decimalDigitFamily[digit.charCodeAt(0) - 48];
          } else {
            return digit;
          }
        }).join('');
      }
      return str;
    };
    var stringValue = makeString(roundedNumber, pic.maximumFactionalPartSize);
    var decimalPos = stringValue.indexOf('.');
    if (decimalPos === -1) {
      stringValue = stringValue + decimal_separator;
    } else {
      stringValue = stringValue.replace('.', decimal_separator);
    }
    while (stringValue.charAt(0) === zero_digit) {
      stringValue = stringValue.substring(1);
    }
    while (stringValue.charAt(stringValue.length - 1) === zero_digit) {
      stringValue = stringValue.substring(0, stringValue.length - 1);
    }
    // bullets 8 & 9:
    decimalPos = stringValue.indexOf(decimal_separator);
    var padLeft = pic.minimumIntegerPartSize - decimalPos;
    var padRight = pic.minimumFactionalPartSize - (stringValue.length - decimalPos - 1);
    stringValue = (padLeft > 0 ? new Array(padLeft + 1).join(zero_digit) : '') + stringValue;
    stringValue = stringValue + (padRight > 0 ? new Array(padRight + 1).join(zero_digit) : '');
    decimalPos = stringValue.indexOf(decimal_separator);
    // bullet 10:
    if (pic.regularGrouping > 0) {
      var groupCount = Math.floor((decimalPos - 1) / pic.regularGrouping);
      for (var group = 1; group <= groupCount; group++) {
        stringValue = [stringValue.slice(0, decimalPos - group * pic.regularGrouping), grouping_separator, stringValue.slice(decimalPos - group * pic.regularGrouping)].join('');
      }
    } else {
      pic.integerPartGroupingPositions.forEach(function (pos) {
        stringValue = [stringValue.slice(0, decimalPos - pos), grouping_separator, stringValue.slice(decimalPos - pos)].join('');
        decimalPos++;
      });
    }
    // bullet 11:
    decimalPos = stringValue.indexOf(decimal_separator);
    pic.fractionalPartGroupingPositions.forEach(function (pos) {
      stringValue = [stringValue.slice(0, pos + decimalPos + 1), grouping_separator, stringValue.slice(pos + decimalPos + 1)].join('');
    });
    // bullet 12:
    decimalPos = stringValue.indexOf(decimal_separator);
    if (pic.picture.indexOf(decimal_separator) === -1 || decimalPos === stringValue.length - 1) {
      stringValue = stringValue.substring(0, stringValue.length - 1);
    }
    // bullet 13:
    if (typeof exponent !== 'undefined') {
      var stringExponent = makeString(exponent, 0);
      padLeft = pic.minimumExponentSize - stringExponent.length;
      if (padLeft > 0) {
        stringExponent = new Array(padLeft + 1).join(zero_digit) + stringExponent;
      }
      stringValue = stringValue + properties['exponent-separator'] + (exponent < 0 ? minus_sign : '') + stringExponent;
    }
    // bullet 14:
    stringValue = pic.prefix + stringValue + pic.suffix;
    return stringValue;
  }

  /**
     * Converts a number to a string using a specified number base
     * @param {number} value - the number to convert
     * @param {number} [radix] - the number base; must be between 2 and 36. Defaults to 10
     * @returns {string} - the converted string
     */
  function formatBase(value, radix) {
    // undefined inputs always return undefined
    if (typeof value === 'undefined') {
      return undefined;
    }

    value = round(value);

    if (typeof radix === 'undefined') {
      radix = 10;
    } else {
      radix = round(radix);
    }

    if (radix < 2 || radix > 36) {
      throw {
        code: 'D3100',
        stack: (new Error()).stack,
        value: radix
      };

    }

    var result = value.toString(radix);

    return result;
  }

  /**
     * Cast argument to number
     * @param {Object} arg - Argument
     * @returns {Number} numeric value of argument
     */
  function number(arg) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    if (typeof arg === 'number') {
      // already a number
      result = arg;
    } else if (typeof arg === 'string' && /^-?[0-9]+(\.[0-9]+)?([Ee][-+]?[0-9]+)?$/.test(arg) && !isNaN(parseFloat(arg)) && isFinite(arg)) {
      result = parseFloat(arg);
    } else if (typeof arg === 'string' && /^(0[xX][0-9A-Fa-f]+)|(0[oO][0-7]+)|(0[bB][0-1]+)$/.test(arg)) {
      result = Number(arg);
    } else if (arg === true) {
      // boolean true casts to 1
      result = 1;
    } else if (arg === false) {
      // boolean false casts to 0
      result = 0;
    } else {
      throw {
        code: "D3030",
        value: arg,
        stack: (new Error()).stack,
        index: 1
      };
    }
    return result;
  }

  /**
     * Absolute value of a number
     * @param {Number} arg - Argument
     * @returns {Number} absolute value of argument
     */
  function abs(arg) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    result = Math.abs(arg);
    return result;
  }

  /**
     * Rounds a number down to integer
     * @param {Number} arg - Argument
     * @returns {Number} rounded integer
     */
  function floor(arg) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    result = Math.floor(arg);
    return result;
  }

  /**
     * Rounds a number up to integer
     * @param {Number} arg - Argument
     * @returns {Number} rounded integer
     */
  function ceil(arg) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    result = Math.ceil(arg);
    return result;
  }

  /**
     * Round to half even
     * @param {Number} arg - Argument
     * @param {Number} [precision] - number of decimal places
     * @returns {Number} rounded integer
     */
  function round(arg, precision) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    if (precision) {
      // shift the decimal place - this needs to be done in a string since multiplying
      // by a power of ten can introduce floating point precision errors which mess up
      // this rounding algorithm - See 'Decimal rounding' in
      // https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Math/round
      // Shift
      var value = arg.toString().split('e');
      arg = +(value[0] + 'e' + (value[1] ? (+value[1] + precision) : precision));

    }

    // round up to nearest int
    result = Math.round(arg);
    var diff = result - arg;
    if (Math.abs(diff) === 0.5 && Math.abs(result % 2) === 1) {
      // rounded the wrong way - adjust to nearest even number
      result = result - 1;
    }
    if (precision) {
      // Shift back
      value = result.toString().split('e');
      /* c8 ignore next */
      result = +(value[0] + 'e' + (value[1] ? (+value[1] - precision) : -precision));
    }
    if (Object.is(result, -0)) { // ESLint rule 'no-compare-neg-zero' suggests this way
      // JSON doesn't do -0
      result = 0;
    }
    return result;
  }

  /**
     * Square root of number
     * @param {Number} arg - Argument
     * @returns {Number} square root
     */
  function sqrt(arg) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    if (arg < 0) {
      throw {
        stack: (new Error()).stack,
        code: "D3060",
        index: 1,
        value: arg
      };
    }

    result = Math.sqrt(arg);

    return result;
  }

  /**
     * Raises number to the power of the second number
     * @param {Number} arg - the base
     * @param {Number} exp - the exponent
     * @returns {Number} rounded integer
     */
  function power(arg, exp) {
    var result;

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    result = Math.pow(arg, exp);

    if (!isFinite(result)) {
      throw {
        stack: (new Error()).stack,
        code: "D3061",
        index: 1,
        value: arg,
        exp: exp
      };
    }

    return result;
  }

  /**
     * Returns a random number 0 <= n < 1
     * @returns {number} random number
     */
  function random() {
    return Math.random();
  }

  /**
     * Evaluate an input and return a boolean
     * @param {*} arg - Arguments
     * @returns {boolean} Boolean
     */
  function boolean(arg) {
    // cast arg to its effective boolean value
    // boolean: unchanged
    // string: zero-length -> false; otherwise -> true
    // number: 0 -> false; otherwise -> true
    // null -> false
    // array: empty -> false; length > 1 -> true
    // object: empty -> false; non-empty -> true
    // function -> false

    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    var result = false;
    if (Array.isArray(arg)) {
      if (arg.length === 1) {
        result = boolean(arg[0]);
      } else if (arg.length > 1) {
        var trues = arg.filter(function (val) {
          return boolean(val);
        });
        result = trues.length > 0;
      }
    } else if (typeof arg === 'string') {
      if (arg.length > 0) {
        result = true;
      }
    } else if (isNumeric(arg)) {
      if (arg !== 0) {
        result = true;
      }
    } else if (arg !== null && typeof arg === 'object' && !isFunction(arg)) {
      if (Object.keys(arg).length > 0) {
        result = true;
      }
    } else if (typeof arg === 'boolean' && arg === true) {
      result = true;
    }
    return result;
  }

  /**
     * Convert a value to boolean, with undefined mapping to false
     * @param {*} value - Value to convert to boolean
     * @returns {boolean} Boolean value (never undefined)
     */
  function boolize(value) {
    var booledValue = boolean(value);
    return typeof booledValue === 'undefined' ? false : booledValue;
  }

  /**
     * returns the Boolean NOT of the arg
     * @param {*} arg - argument
     * @returns {boolean} - NOT arg
     */
  function not(arg) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    return !boolean(arg);
  }

  /**
     * Helper function to build the arguments to be supplied to the function arg of the
  * HOFs map, filter, first, each, sift and single
     * @param {function} func - the function to be invoked
     * @param {*} arg1 - the first (required) arg - the value
     * @param {*} arg2 - the second (optional) arg - the position (index or key)
     * @param {*} arg3 - the third (optional) arg - the whole structure (array or object)
     * @returns {*[]} the argument list
     */
  function hofFuncArgs(func, arg1, arg2, arg3) {
    var func_args = [arg1]; // the first arg (the value) is required
    // the other two are optional - only supply it if the function can take it
    var length = getFunctionArity(func);
    if (length >= 2) {
      func_args.push(arg2);
    }
    if (length >= 3) {
      func_args.push(arg3);
    }
    return func_args;
  }

  /**
     * Create a map from an array of arguments
     * @param {Array} [arr] - array to map over
     * @param {Function} func - function to apply
     * @returns {Array} Map array
     */
  async function map(arr, func) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    var result = createSequence();
    // do the map - iterate over the arrays, and invoke func
    for (var i = 0; i < arr.length; i++) {
      var func_args = hofFuncArgs(func, arr[i], i, arr);
      // invoke func
      var res = await func.apply(this, func_args);
      if (typeof res !== 'undefined') {
        result.push(res);
      }
    }

    return result;
  }

  /**
     * Create a map from an array of arguments
     * @param {Array} [arr] - array to filter
     * @param {Function} func - predicate function
     * @returns {Array} Map array
     */
  async function filter(arr, func) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    var result = createSequence();

    for (var i = 0; i < arr.length; i++) {
      var entry = arr[i];
      var func_args = hofFuncArgs(func, entry, i, arr);
      // invoke func
      var res = await func.apply(this, func_args);
      if (boolean(res)) {
        result.push(entry);
      }
    }

    return result;
  }

  /**
     * Parallel map over an array using Promise.all
     * Treats single values as single-element arrays and supports JSONata lambdas and native functions (sync/async)
     * @param {Array|*} [arr] - array (or single value) to map over
     * @param {Function} func - mapper function (value[, index[, array]]) -> value
     * @returns {Array|undefined} Array of mapped values (excluding undefined), or undefined if input is undefined
     */
  async function pMap(arr, func) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    // If not an array, treat as array of a single element
    if (!Array.isArray(arr)) {
      arr = createSequence(arr);
    }

    if (arr.length === 0) {
      return createSequence();
    }

    // Fire all mapping invocations concurrently
    var promises = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      const idx = i;
      const entry = arr[idx];
      promises[idx] = (async () => {
        var func_args = hofFuncArgs(func, entry, idx, arr);
        var res = await func.apply(this, func_args);
        return res;
      })();
    }

    var interim = await Promise.all(promises);
    var result = createSequence();
    for (var j = 0; j < interim.length; j++) {
      if (typeof interim[j] !== 'undefined') {
        result.push(interim[j]);
      }
    }
    return result;
  }

  /**
    * Parallel map with concurrency limit over an array
    * Treats single values as single-element arrays and supports JSONata lambdas and native functions (sync/async).
    * An optional key function can be provided to assign each item to a specific lane (0..limit-1).
    * The key can be any value: numbers use modulo; strings are hashed deterministically; booleans map to 0/1;
    * arrays/objects are stably stringified then hashed; null/undefined fall back to round-robin.
    * Items within a lane are processed sequentially; lanes run in parallel up to the limit.
    * @param {Array|*} [arr] - array (or single value) to map over
    * @param {number} limit - maximum number of concurrent operations (>= 1)
    * @param {Function} func - mapper function (value[, index[, array]]) -> value
    * @param {Function} [keyFunc] - optional lane key function (value[, index[, array]]) -> any
    * @returns {Array|undefined} Array of mapped values (excluding undefined), or undefined if input is undefined
    */
  async function pLimit(arr, limit, func, keyFunc) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    // If not an array, treat as array of a single element
    if (!Array.isArray(arr)) {
      arr = createSequence(arr);
    }

    // Concurrency limit: rely on signature for type; coerce and clamp to at least 1
    limit = Math.trunc(limit);
    if (!isFinite(limit) || limit < 1) {
      limit = 1;
    }

    if (arr.length === 0) {
      return createSequence();
    }

    var mapped = new Array(arr.length);
    var self = this;

    // Build lane queues
    var laneCount = Math.min(limit, arr.length);
    var lanes = new Array(laneCount);
    for (var li = 0; li < laneCount; li++) lanes[li] = [];

    for (var idx = 0; idx < arr.length; idx++) {
      var entry = arr[idx];
      var laneIndex;
      if (typeof keyFunc !== 'undefined') {
        var keyArgs = hofFuncArgs(keyFunc, entry, idx, arr);
        var keyVal = await keyFunc.apply(self, keyArgs);
        if (typeof keyVal === 'number') {
          var n = Math.trunc(keyVal);
          if (!isFinite(n)) {
            laneIndex = idx % laneCount; // fallback to round-robin
          } else {
            laneIndex = ((n % laneCount) + laneCount) % laneCount; // normalized modulo
          }
        } else if (typeof keyVal === 'string') {
          laneIndex = _hashString(keyVal) % laneCount;
        } else if (typeof keyVal === 'boolean') {
          laneIndex = (keyVal ? 1 : 0) % laneCount;
        } else if (keyVal === null || typeof keyVal === 'undefined') {
          laneIndex = idx % laneCount; // undefined/null -> round-robin
        } else {
          // Use stable stringify + hash for all other types
          var hv = _hashString(_stableStringify(keyVal));
          laneIndex = hv % laneCount;
        }
      } else {
        // default round-robin assignment
        laneIndex = idx % laneCount;
      }
      lanes[laneIndex].push(idx);
    }

    // Each lane processes its queue sequentially
    var workers = lanes.map((queue) => (async () => {
      for (var qi = 0; qi < queue.length; qi++) {
        var i = queue[qi];
        var v = arr[i];
        var func_args = hofFuncArgs(func, v, i, arr);
        var res = await func.apply(self, func_args);
        mapped[i] = res;
      }
    })());

    await Promise.all(workers);

    var result = createSequence();
    for (var k = 0; k < mapped.length; k++) {
      if (typeof mapped[k] !== 'undefined') {
        result.push(mapped[k]);
      }
    }
    return result;
  }

  /**
     * Deterministic hash of any JSON value into a 32-bit unsigned integer
     * - Strings are hashed as-is
     * - Numbers/booleans/null are stringified and hashed
     * - Arrays/objects are stably stringified with sorted keys, then hashed
     * @param {*} [value] - value to hash
     * @returns {number|undefined} Unsigned 32-bit integer hash, or undefined if input is undefined
     */
  function hash(value) {
    // undefined inputs always return undefined
    if (typeof value === 'undefined') {
      return undefined;
    }
    var str;
    if (typeof value === 'string') {
      str = value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      str = JSON.stringify(value);
    } else {
      str = _stableStringify(value);
    }
    return _hashString(str);
  }

  /**
     * Find the first element in an array that satisfies a predicate (like Array.find)
     * Accepts a JSONata lambda or native JS function as the predicate.
     * If the first argument is a single value, it is treated as an array of one element.
     * @param {Array|*} [arr] - array (or single value) to search
     * @param {Function} func - predicate function (value[, index[, array]]) -> truthy to select
     * @returns {*} The first matching element, or undefined if none match or input is undefined
     */
  async function first(arr, func) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    // If not an array, treat as array of a single element
    if (!Array.isArray(arr)) {
      arr = createSequence(arr);
    }

    for (var i = 0; i < arr.length; i++) {
      var entry = arr[i];
      var func_args = hofFuncArgs(func, entry, i, arr);
      // invoke func
      var res = await func.apply(this, func_args);
      if (boolean(res)) {
        return entry;
      }
    }

    // no match found => undefined (consistent with Array.find)
    return undefined;
  }

  /**
     * Determine whether every item in a collection matches a predicate.
     * Undefined input is treated as an empty collection.
     * @param {Array|*} [arr] - array (or single value) to test
     * @param {Function} func - predicate function
     * @returns {boolean} True when all predicate evaluations are truthy
     */
  async function all(arr, func) {
    arr = normalizeCollectionInput(arr);

    for (var i = 0; i < arr.length; i++) {
      var entry = arr[i];
      var func_args = hofFuncArgs(func, entry, i, arr);
      var res = await func.apply(this, func_args);
      if (!boolean(res)) {
        return false;
      }
    }

    return true;
  }

  /**
     * Determine whether any item in a collection matches a predicate.
     * Undefined input is treated as an empty collection.
     * @param {Array|*} [arr] - array (or single value) to test
     * @param {Function} func - predicate function
     * @returns {boolean} True when any predicate evaluation is truthy
     */
  async function any(arr, func) {
    arr = normalizeCollectionInput(arr);

    for (var i = 0; i < arr.length; i++) {
      var entry = arr[i];
      var func_args = hofFuncArgs(func, entry, i, arr);
      var res = await func.apply(this, func_args);
      if (boolean(res)) {
        return true;
      }
    }

    return false;
  }

  /**
     * Wrap a callable so it returns a result object instead of throwing.
     * @param {Function} func - function to wrap
     * @returns {Object} Wrapped fumifier function
     */
  function safe(func) {
    if (!isFunction(func)) {
      throw {
        code: 'T0410',
        stack: (new Error()).stack,
        token: 'safe',
        index: 1
      };
    }

    return defineFunction(async function() {
      try {
        var result = await invokeCallable(func, this, Array.prototype.slice.call(arguments));
        return {
          ok: true,
          result,
          error: undefined
        };
      } catch (error) {
        // The error is handled here, so it must not stay in the verbose diagnostics
        retractDiagnostic(error);
        return {
          ok: false,
          result: undefined,
          error: sanitizeSafeError(error)
        };
      }
    });
  }

  /**
     * Memoize a callable for the lifetime of the returned wrapper.
     * @param {Function} func - function to memoize
     * @returns {Object} Wrapped fumifier function
     */
  function memoize(func) {
    if (!isFunction(func)) {
      throw {
        code: 'T0410',
        stack: (new Error()).stack,
        token: 'memoize',
        index: 1
      };
    }

    var cache = new Map();

    return defineFunction(async function() {
      var args = Array.prototype.slice.call(arguments);
      var key = _stableMemoizeKey(args);

      if (cache.has(key)) {
        return await cache.get(key);
      }

      var self = this;
      var pending = Promise.resolve().then(async function() {
        return await invokeCallable(func, self, args);
      });
      cache.set(key, pending);

      try {
        var resolved = await pending;
        cache.set(key, Promise.resolve(resolved));
        return resolved;
      } catch (error) {
        cache.delete(key);
        throw error;
      }
    });
  }

  /**
     * Given an array, find the single element matching a specified condition
     * Throws an exception if the number of matching elements is not exactly one
     * @param {Array} [arr] - array to filter
     * @param {Function} [func] - predicate function
     * @returns {*} Matching element
     */
  async function single(arr, func) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    var hasFoundMatch = false;
    var result;

    for (var i = 0; i < arr.length; i++) {
      var entry = arr[i];
      var positiveResult = true;
      if (typeof func !== 'undefined') {
        var func_args = hofFuncArgs(func, entry, i, arr);
        // invoke func
        var res = await func.apply(this, func_args);
        positiveResult = boolean(res);
      }
      if (positiveResult) {
        if(!hasFoundMatch) {
          result = entry;
          hasFoundMatch = true;
        } else {
          throw {
            stack: (new Error()).stack,
            code: "D3138",
            index: i
          };
        }
      }
    }

    if(!hasFoundMatch) {
      throw {
        stack: (new Error()).stack,
        code: "D3139"
      };
    }

    return result;
  }

  /**
     * Convolves (zips) each value from a set of arrays
     * @param {Array} [args] - arrays to zip
     * @returns {Array} Zipped array
     */
  function zip() {
    // this can take a variable number of arguments
    var result = [];
    var args = Array.prototype.slice.call(arguments);
    // length of the shortest array
    var length = Math.min.apply(Math, args.map(function (arg) {
      if (Array.isArray(arg)) {
        return arg.length;
      }
      return 0;
    }));
    for (var i = 0; i < length; i++) {
      var tuple = args.map((arg) => {
        return arg[i];
      });
      result.push(tuple);
    }
    return result;
  }

  /**
     * Fold left function
     * @param {Array} sequence - Sequence
     * @param {Function} func - Function
     * @param {Object} init - Initial value
     * @returns {*} Result
     */
  async function foldLeft(sequence, func, init) {
    // undefined inputs always return undefined
    if (typeof sequence === 'undefined') {
      return undefined;
    }

    var result;

    var arity = getFunctionArity(func);
    if (arity < 2) {
      throw {
        stack: (new Error()).stack,
        code: "D3050",
        index: 1
      };
    }

    var index;
    if (typeof init === 'undefined' && sequence.length > 0) {
      result = sequence[0];
      index = 1;
    } else {
      result = init;
      index = 0;
    }

    while (index < sequence.length) {
      var args = [result, sequence[index]];
      if (arity >= 3) {
        args.push(index);
      }
      if (arity >= 4) {
        args.push(sequence);
      }
      result = await func.apply(this, args);
      index++;
    }

    return result;
  }

  /**
     * Return keys for an object
     * @param {Object} arg - Object
     * @returns {Array} Array of keys
     */
  function keys(arg) {
    var result = createSequence();

    if (Array.isArray(arg)) {
      // merge the keys of all of the items in the array
      var merge = {};
      arg.forEach(function (item) {
        var allkeys = keys(item);
        allkeys.forEach(function (key) {
          merge[key] = true;
        });
      });
      result = keys(merge);
    } else if (arg !== null && typeof arg === 'object' && !isFunction(arg)) {
      Object.keys(arg).forEach(key => result.push(key));
    }
    return result;
  }

  /**
     * Return value from an object for a given key
     * @param {Object} input - Object/Array
     * @param {String} key - Key in object
     * @returns {*} Value of key in object
     */
  function lookup(input, key) {
    // lookup the 'name' item in the input
    var result;
    if (Array.isArray(input)) {
      result = createSequence();
      for(var ii = 0; ii < input.length; ii++) {
        var res =  lookup(input[ii], key);
        if (typeof res !== 'undefined') {
          if (Array.isArray(res)) {
            res.forEach(val => result.push(val));
          } else {
            result.push(res);
          }
        }
      }
    } else if (input !== null && typeof input === 'object' && !isFunction(input)) {
      result = input[key];
    }
    return result;
  }

  /**
     * Append second argument to first
     * @param {Array|Object} arg1 - First argument
     * @param {Array|Object} arg2 - Second argument
     * @returns {*} Appended arguments
     */
  function append(arg1, arg2) {
    // disregard undefined args
    if (typeof arg1 === 'undefined') {
      return arg2;
    }
    if (typeof arg2 === 'undefined') {
      return arg1;
    }
    // if either argument is not an array, make it so
    if (!Array.isArray(arg1)) {
      arg1 = createSequence(arg1);
    }
    if (!Array.isArray(arg2)) {
      arg2 = [arg2];
    }
    return arg1.concat(arg2);
  }

  /**
     * Determines if the argument is undefined
     * @param {*} arg - argument
     * @returns {boolean} False if argument undefined, otherwise true
     */
  function exists(arg) {
    if (typeof arg === 'undefined') {
      return false;
    } else {
      return true;
    }
  }

  /**
     * Splits an object into an array of object with one property each
     * @param {*} arg - the object to split
     * @returns {*} - the array
     */
  function spread(arg) {
    var result = createSequence();

    if (Array.isArray(arg)) {
      // spread all of the items in the array
      arg.forEach(function (item) {
        result = append(result, spread(item));
      });
    } else if (arg !== null && typeof arg === 'object' && !isLambda(arg)) {
      for (var key in arg) {
        var obj = {};
        obj[key] = arg[key];
        result.push(obj);
      }
    } else {
      result = arg;
    }
    return result;
  }

  /**
     * Merges an array of objects into a single object.  Duplicate properties are
     * overridden by entries later in the array
     * @param {*} arg - the objects to merge
     * @returns {*} - the object
     */
  function merge(arg) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    var result = {};

    arg.forEach(function (obj) {
      for (var prop in obj) {
        result[prop] = obj[prop];
      }
    });
    return result;
  }

  /**
     * Reverses the order of items in an array
     * @param {Array} arr - the array to reverse
     * @returns {Array} - the reversed array
     */
  function reverse(arr) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    if (arr.length <= 1) {
      return arr;
    }

    var length = arr.length;
    var result = new Array(length);
    for (var i = 0; i < length; i++) {
      result[length - i - 1] = arr[i];
    }

    return result;
  }

  /**
     *
     * @param {*} obj - the input object to iterate over
     * @param {*} func - the function to apply to each key/value pair
     * @returns {Array} - the resultant array
     */
  async function each(obj, func) {
    var result = createSequence();

    for (var key in obj) {
      var func_args = hofFuncArgs(func, obj[key], key, obj);
      // invoke func
      var val = await func.apply(this, func_args);
      if(typeof val !== 'undefined') {
        result.push(val);
      }
    }

    return result;
  }

  /**
     *
     * @param {string} [message] - the message to attach to the error
     * @throws custom error with code 'D3137'
     */
  function error(message) {
    throw {
      code: "D3137",
      stack: (new Error()).stack,
      message: message || "$error() function evaluated"
    };
  }

  /**
     *
     * @param {boolean} condition - the condition to evaluate
     * @param {string} [message] - the message to attach to the error
     * @throws custom error with code 'D3137'
     * @returns {undefined}
     */
  function assert(condition, message) {
    if(!condition) {
      throw {
        code: "D3141",
        stack: (new Error()).stack,
        message: message || "$assert() statement failed"
      };
    }

    return undefined;
  }

  /**
     *
     * @param {*} [value] - the input to which the type will be checked
     * @returns {string} - the type of the input
     */
  function type(value) {
    if (value === undefined) {
      return undefined;
    }

    if (value === null) {
      return 'null';
    }

    if (isNumeric(value)) {
      return 'number';
    }

    if (typeof value === 'string') {
      return 'string';
    }

    if (typeof value === 'boolean') {
      return 'boolean';
    }

    if(Array.isArray(value)) {
      return 'array';
    }

    if(isFunction(value)) {
      return 'function';
    }

    return 'object';
  }

  /**
     * Implements the merge sort (stable) with optional comparator function
     *
     * @param {Array} arr - the array to sort
     * @param {*} comparator - comparator function
     * @returns {Array} - sorted array
     */
  async function sort(arr, comparator) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    if (arr.length <= 1) {
      return arr;
    }

    var comp;
    if (typeof comparator === 'undefined') {
      // inject a default comparator - only works for numeric or string arrays
      if (!isArrayOfNumbers(arr) && !isArrayOfStrings(arr)) {
        throw {
          stack: (new Error()).stack,
          code: "D3070",
          index: 1
        };
      }

      comp = async function (a, b) {
        return a > b;
      };
    } else {
      // for internal usage of functionSort (i.e. order-by syntax)
      comp = comparator;
    }

    var merge = async function (l, r) {
      var merge_iter = async function (result, left, right) {
        if (left.length === 0) {
          Array.prototype.push.apply(result, right);
        } else if (right.length === 0) {
          Array.prototype.push.apply(result, left);
        } else if (await comp(left[0], right[0])) { // invoke the comparator function
          // if it returns true - swap left and right
          result.push(right[0]);
          await merge_iter(result, left, right.slice(1));
        } else {
          // otherwise keep the same order
          result.push(left[0]);
          await merge_iter(result, left.slice(1), right);
        }
      };
      var merged = [];
      await merge_iter(merged, l, r);
      return merged;
    };

    var msort = async function (array) {
      if (!Array.isArray(array) || array.length <= 1) {
        return array;
      } else {
        var middle = Math.floor(array.length / 2);
        var left = array.slice(0, middle);
        var right = array.slice(middle);
        left = await msort(left);
        right = await msort(right);
        return await merge(left, right);
      }
    };

    var result = await msort(arr);

    return result;
  }

  /**
     * Randomly shuffles the contents of an array
     * @param {Array} arr - the input array
     * @returns {Array} the shuffled array
     */
  function shuffle(arr) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    if (arr.length <= 1) {
      return arr;
    }

    // shuffle using the 'inside-out' variant of the Fisher-Yates algorithm
    var result = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var j = Math.floor(Math.random() * (i + 1)); // random integer such that 0 ≤ j ≤ i
      if (i !== j) {
        result[i] = result[j];
      }
      result[j] = arr[i];
    }

    return result;
  }

  /**
     * Returns the values that appear in a sequence, with duplicates eliminated.
     * @param {Array} arr - An array or sequence of values
     * @returns {Array} - sequence of distinct values
     */
  function distinct(arr) {
    // undefined inputs always return undefined
    if (typeof arr === 'undefined') {
      return undefined;
    }

    if(!Array.isArray(arr) || arr.length <= 1) {
      return arr;
    }

    var results = isSequence(arr) ? createSequence() : [];

    for(var ii = 0; ii < arr.length; ii++) {
      var value = arr[ii];
      // is this value already in the result sequence?
      var includes = false;
      for(var jj = 0; jj < results.length; jj++) {
        if (deepEquals(value, results[jj])) {
          includes = true;
          break;
        }
      }
      if(!includes) {
        results.push(value);
      }
    }
    return results;
  }

  /**
     * Applies a predicate function to each key/value pair in an object, and returns an object containing
     * only the key/value pairs that passed the predicate
     *
     * @param {object} arg - the object to be sifted
     * @param {object} func - the predicate function (lambda or native)
     * @returns {object} - sifted object
     */
  async function sift(arg, func) {
    var result = {};

    for (var item in arg) {
      var entry = arg[item];
      var func_args = hofFuncArgs(func, entry, item, arg);
      // invoke func
      var res = await func.apply(this, func_args);
      if (boolean(res)) {
        result[item] = entry;
      }
    }

    // empty objects should be changed to undefined
    if (Object.keys(result).length === 0) {
      result = undefined;
    }

    return result;
  }

  /**
     * Omits key/value pairs from an object where the key matches any of the strings in the provided array
     *
     * @param {object} arg - the object to filter
     * @param {string|Array} keysToOmit - string or array of strings specifying keys to omit
     * @returns {object} - object with specified keys omitted
     */
  function omitKeys(arg, keysToOmit) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    // Handle empty or undefined keysToOmit - return a shallow copy
    if (typeof keysToOmit === 'undefined' || keysToOmit === null) {
      return JSON.parse(string(arg));
    }

    // Normalize keysToOmit to an array
    var keysArray;
    if (typeof keysToOmit === 'string') {
      keysArray = [keysToOmit];
    } else if (Array.isArray(keysToOmit)) {
      keysArray = keysToOmit;
    } else {
      keysArray = [keysToOmit];
    }

    var result = {};

    for (var key in arg) {
      // Check if this key should be omitted
      var shouldOmit = false;
      for (var i = 0; i < keysArray.length; i++) {
        if (key === string(keysArray[i])) {
          shouldOmit = true;
          break;
        }
      }

      if (!shouldOmit) {
        result[key] = arg[key];
      }
    }

    return result;
  }

  /**
     * Selects key/value pairs from an object where the key matches any of the strings in the provided array
     *
     * @param {object} arg - the object to filter
     * @param {string|Array} keysToSelect - string or array of strings specifying keys to select
     * @returns {object} - object with only the specified keys included
     */
  function selectKeys(arg, keysToSelect) {
    // undefined inputs always return undefined
    if (typeof arg === 'undefined') {
      return undefined;
    }

    // Handle empty or undefined keysToSelect - return empty object
    if (typeof keysToSelect === 'undefined' || keysToSelect === null) {
      return {};
    }

    // Normalize keysToSelect to an array
    var keysArray;
    if (typeof keysToSelect === 'string') {
      keysArray = [keysToSelect];
    } else if (Array.isArray(keysToSelect)) {
      keysArray = keysToSelect;
    } else {
      keysArray = [keysToSelect];
    }

    var result = {};

    for (var key in arg) {
      // Check if this key should be selected
      var shouldSelect = false;
      for (var i = 0; i < keysArray.length; i++) {
        if (key === string(keysArray[i])) {
          shouldSelect = true;
          break;
        }
      }

      if (shouldSelect) {
        result[key] = arg[key];
      }
    }

    return result;
  }

  /**
     * Test a string a gainst the FHIR decimal datatype RegEx
     * @param {String} str - the string to test
     * @returns {Boolean} - boolean
     */
  function isStrFhirDecimal (str) {
    // RegEx taken form the FHIR spec for the decimal datatype: https://www.hl7.org/fhir/r4/datatypes.html
    return /^-?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(str);
  }

  /**
     * Check if a value can be converted to a number according to the FHIR decimal datatype
     * @param {Number | String} val - the value to check
     * @returns {Boolean} - boolean
     */
  function _isNumeric (val) {
    // undefined inputs always return undefined
    if (typeof val === 'undefined') return undefined;
    // if the value is a number, check if it's not infinity or NaN using the internal isNumeric util function
    if (typeof val === 'number') return isNumeric(val);
    // if the value is a string, check if it matches the FHIR decimal RegEx
    if (typeof val === 'string') return isStrFhirDecimal(val);

    // all other types return false (not an error)
    return false;
  }

  /**
     * Waits for the provided period of time
     * @param {number} ms - wait for `ms` milliseconds
     * @returns {undefined}
     */
  function wait (ms) {
    if (typeof ms !== 'number') {
      throw {
        stack: (new Error()).stack,
        code: "T0410",
        value: ms
      };
    }
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
     * Like $millis(), returns the current dateTime in milliseconds,
     * but unlike $millis(), will return a new value in each invokation instead of the registered timestamp
     * @param {string} [picture] - optional format picture or alias
     * @param {string} [timezone] - optional timezone used when formatting
     * @returns {number|string} milliseconds since midnight, January 1, 1970 UTC or a formatted timestamp
     */
  function rightNow (picture, timezone) {
    const now = new Date();

    if (typeof picture !== 'undefined') {
      return datetime.fromMillis(now.getTime(), picture, timezone);
    }

    return now.getTime();
  }

  /**
   * Capitalizes the first character of a string. Does not trim the string, assumed first character is a letter.
   * @param {string} str - the string to capitalize
   * @returns {string|undefined} - the capitalized string or undefined if input is undefined
   * @throws {Error} if the input is not a string
   */
  function initCapOnce (str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') return undefined;
    if (typeof str !== 'string') {
      throw {
        stack: (new Error()).stack,
        code: "T0410",
        token: 'initCapOnce',
        index: 1
      };
    }
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  /**
   * Trims and normalizes whitespace accross entire string, then capitalizes the first character of each word.
   * @param {string} str - the string to capitalize
   * @returns {string|undefined} - the capitalized string or undefined if input is undefined
   * @throws {Error} if the input is not a string
   */
  function initCap (str) {
    // undefined inputs always return undefined
    if (typeof str === 'undefined') return undefined;
    if (typeof str !== 'string') {
      throw {
        stack: (new Error()).stack,
        code: "T0410",
        token: 'initCap',
        index: 1
      };
    }
    // normalize whitespace using JSONata's native trim function
    str = trim(str);
    // capitalize first character of each word
    return str.split(' ').map(initCapOnce).join(' ');
  }

  /**
   * Generate a UUID - random if no seed provided, deterministic if seed provided
   * @param {*} [seed] - optional seed value
   * @returns {string} UUID string
   */
  function uuid(seed) {
    try {
      return generateUuid(seed);
    } catch (error) {
      throw {
        code: "F3014",
        stack: (new Error()).stack,
        errorMessage: error.message || 'Unknown error generating UUID',
        value: seed
      };
    }
  }

  /**
   * Generate a FHIR reference with urn:uuid: prefix from a FHIR resource
   * @param {Object} resource - FHIR resource object
   * @returns {string} FHIR reference string
   */
  function reference(resource) {
    try {
      return generateReference(resource);
    } catch (error) {
      throw {
        code: "F3014",
        stack: (new Error()).stack,
        errorMessage: error.message || 'Unknown error generating reference',
        value: resource
      };
    }
  }

  return {
    sum, count, max, min, average,
    string, stringify, substring, substringBefore, substringAfter, lowercase, uppercase, length, trim, pad,
    match, contains, replace, split, join, startsWith, endsWith, matches, isEmpty, isNumeric: _isNumeric,
    formatNumber, formatBase, number, floor, ceil, round, abs, sqrt, power, random,
    boolean, boolize, not,
    map, zip, filter, pMap, pLimit, first, all, any, safe, memoize, single, foldLeft, sift, omitKeys, selectKeys,
    keys, lookup, append, exists, spread, merge, reverse, each, error, assert, type, sort, shuffle, distinct,
    base64encode, base64decode,  encodeUrlComponent, encodeUrl, decodeUrlComponent, decodeUrl,
    wait, rightNow, initCapOnce, initCap, uuid, reference, hash
  };
})();

export default functions;
