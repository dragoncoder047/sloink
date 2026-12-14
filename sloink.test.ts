import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, expect, test } from "bun:test";
import {
    Hole,
    NamespaceResolver,
    SloinkError,
    unsloink,
    sloink,
} from "./sloink";

GlobalRegistrator.register();

const defaultResolver = new NamespaceResolver(globalThis as any);

function roundtrip<T>(
    obj: T,
    resolver: NamespaceResolver = defaultResolver,
): T {
    const s = sloink(obj, resolver);
    // console.log("serialized is", s);
    return unsloink(JSON.parse(JSON.stringify(s)), resolver) as T;
}

test("plain values", () => {
    expect(roundtrip(1)).toBe(1);
    expect(roundtrip(null)).toBeNull();
    expect(roundtrip(undefined)).toBeUndefined();
    expect(roundtrip("foo")).toBe("foo");
    expect(roundtrip(NaN)).toBeNaN();
    expect(roundtrip(Infinity)).toEqual(Infinity);
    expect(roundtrip(-Infinity)).toEqual(-Infinity);
});

test("basic", () => {
    const obj = { a: 1, b: 2, c: [1, 2, { d: 3 }], e: null, f: true };
    expect(roundtrip(obj)).toEqual(obj);
});

test("non-JSON atoms", () => {
    const obj = { a: null, b: undefined, c: NaN, d: Infinity, e: -Infinity };
    expect(roundtrip(obj)).toEqual(obj);
});

describe("references", () => {
    test("circular references", () => {
        const obj: any = { a: 1 };
        obj.self = obj;
        const roundtripped = roundtrip(obj);
        expect(roundtripped.self).toBe(roundtripped);
    });
    test("shared structure", () => {
        const obj = { a: 1, b: 2 };
        const arr = [obj, obj, { obj }] as const;
        const roundtripped = roundtrip(arr);
        expect(roundtripped).toEqual(arr);
        expect(roundtripped[0]).toBe(roundtripped[1]);
        expect(roundtripped[1]).toBe(roundtripped[2].obj);
    });
    test("shared builder-built values keep identity", () => {
        // Values serialized via a builder (URL, Date, Map, ...) used to
        // corrupt the command stream when referenced more than once,
        // because their first occurrence never registered a reference.
        const url = new URL("https://example.com/path");
        const date = new Date("2024-01-02T03:04:05Z");
        const map = new Map([["a", 1]]);
        const set = new Set([1, 2]);
        const regex = /abc/gu;
        const roundtripped = roundtrip({
            urls: [url, url],
            dates: { first: date, second: { date } },
            maps: [map, map],
            sets: [set, set],
            regexes: [regex, regex],
        });
        expect(roundtripped.urls[0]).toBe(roundtripped.urls[1]);
        expect(roundtripped.dates.first).toBe(roundtripped.dates.second.date);
        expect(roundtripped.maps[0]).toBe(roundtripped.maps[1]);
        expect(roundtripped.sets[0]).toBe(roundtripped.sets[1]);
        expect(roundtripped.regexes[0]).toBe(roundtripped.regexes[1]);
    });
    test("nested objects sharing a sub-object", () => {
        // Regression test: nested CSTNodes sharing a Span (which holds a
        // shared URL) threw "Unknown constructor: [object Object]".
        class Span {
            constructor(
                public file: URL,
                public begin: number,
            ) {}
        }
        class Node {
            constructor(
                public span: Span,
                public children: Node[] = [],
            ) {}
        }
        const url = new URL("core:builtins/stdlib.bk");
        const span = new Span(url, 0);
        const tree = new Node(span, [
            new Node(span),
            new Node(new Span(url, 5)),
        ]);
        const roundtripped = roundtrip(
            tree,
            new NamespaceResolver({ Span, Node }),
        );
        expect(roundtripped).toBeInstanceOf(Node);
        expect(roundtripped.children[0]!.span).toBe(roundtripped.span);
        expect(roundtripped.children[1]!.span.file).toBe(
            roundtripped.span.file,
        );
        expect(roundtripped.children[1]!.span.begin).toBe(5);
    });
});

describe("non-primitive builtin types", () => {
    test("Date, URL, RegExp, Map, Set, BigInt", () => {
        const obj = {
            date: new Date("2024-01-02T03:04:05Z"),
            url: new URL("https://example.com/path"),
            regex: /abc/gu,
            map: new Map([["a", 1]]),
            set: new Set([1, 2, 3]),
            bigint: 42n,
        };
        expect(roundtrip(obj)).toEqual(obj);
    });

    test("HTML", () => {
        const html = document.createElement("span");
        html.innerHTML = "<a href=foo>hi</a>";
        const roundtripped = roundtrip(html);
        expect(roundtripped).toBeInstanceOf(HTMLSpanElement);
        expect(roundtripped.firstChild).toBeInstanceOf(HTMLAnchorElement);
    });
});

describe("custom resolver", () => {
    test("restores prototype", () => {
        class Dog {
            constructor(
                public loudness: number,
                public sound: string,
            ) {}
            woof() {
                return this.sound.repeat(this.loudness) + "!";
            }
        }
        const obj = new Dog(3, "wow");
        const roundtripped = roundtrip(obj, new NamespaceResolver({ Dog }));
        expect(roundtripped).toBeInstanceOf(Dog);
        expect(roundtripped.woof()).toEqual("wowwowwow!");
    });
    test("works with minifier-renamed classes", () => {
        class z {
            constructor(public foo: number) {}
        }
        const obj = new z(1);
        const roundtripped = roundtrip(obj, new NamespaceResolver({ Foo: z }));
        expect(roundtripped).toBeInstanceOf(z);
    });
});

describe("can't sloink", () => {
    test("functions", () => {
        const obj = { fn() {} };
        expect(() => roundtrip(obj)).toThrowError(
            new SloinkError("Can't sloink functions."),
        );
    });
    test("anonymous classes", () => {
        const obj = new (class {
            foo = 1;
        })();
        expect(() => roundtrip(obj)).toThrowError(
            new SloinkError(
                "Can't sloink objects with anonymous constructors.",
            ),
        );
    });
    test("uninterned Symbols", () => {
        expect(roundtrip(Symbol.for("foo"))).toBe(Symbol.for("foo"));
        expect(roundtrip(Symbol.iterator)).toBe(Symbol.iterator);
        expect(() => roundtrip(Symbol("foo"))).toThrowError(
            new SloinkError("Can't sloink uninterned symbols."),
        );
    });
});

describe("replacer", () => {
    test("can delete object keys", () => {
        const value = { x: 1, y: 2 };
        const serialized = sloink(value, defaultResolver, (key, value) =>
            key === "y" ? undefined : value,
        );
        expect(unsloink(serialized)).toEqual({ x: 1 });
    });

    test("can delete array elements", () => {
        const value = [1, 2, "a", "b"];
        const serialized = sloink(value, defaultResolver, (key, value) =>
            (key as number) & 1 ? value : undefined,
        );
        expect(unsloink(serialized)).toEqual([2, "b"]);
    });

    test("does not serialize deleted keys", () => {
        // An uninterned symbol would normally throw on serialization
        const key = Symbol("removed");
        const value = { [key]: 1 };
        const serialized = sloink(value, defaultResolver, () => undefined);
        expect(unsloink(serialized)).toEqual({});
    });
});

describe("holes", () => {
    describe("A", () => {
        const value = { x: 1, y: 2, a: Symbol(234), b: Symbol("hi") };
        const serialized = sloink(value, defaultResolver, (_key, obj) => {
            if (typeof obj === "symbol") return new Hole(obj.description);
            return obj;
        });
        test("_aaa", () => {
            expect(
                unsloink(serialized, defaultResolver, (data) => data + "_aaa"),
            ).toEqual({ x: 1, y: 2, a: "234_aaa", b: "hi_aaa" });
        });
        test("_bbb", () => {
            expect(
                unsloink(serialized, defaultResolver, (data) => data + "_bbb"),
            ).toEqual({ x: 1, y: 2, a: "234_bbb", b: "hi_bbb" });
        });
        test("no hole filler errors", () => {
            expect(() => unsloink(serialized, defaultResolver)).toThrowError(
                new SloinkError("Data has holes but no hole filler provided."),
            );
        });
    });
    describe("B", () => {
        class Foo {
            constructor(
                public a: string,
                public b: string,
            ) {}
        }
        const value = {
            x: 1,
            y: 2,
            a: new Foo("a", "b"),
            b: new Foo("c", "d"),
        };
        const serialized = sloink(value, defaultResolver, (_key, obj) => {
            if (obj instanceof Foo) return new Hole([obj.a, obj.b]);
            return obj;
        });
        test("_1_", () => {
            expect(
                unsloink(
                    serialized,
                    defaultResolver,
                    ([data1, data2]) => `${data1}_1_${data2}`,
                ),
            ).toEqual({ x: 1, y: 2, a: "a_1_b", b: "c_1_d" });
        });
        test("_2_", () => {
            expect(
                unsloink(
                    serialized,
                    defaultResolver,
                    ([data1, data2]) => `${data1}_2_${data2}`,
                ),
            ).toEqual({ x: 1, y: 2, a: "a_2_b", b: "c_2_d" });
        });
    });
});
