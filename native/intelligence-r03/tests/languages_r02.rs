//! R02 parser-level tests for C#, Java and C++ (lexer, definitions, imports,
//! calls, typed-variable hints, test detection and a basic Engine collection).

use serde_json::{json, Value};
use shledy_intelligence_r03::lexer::Lang;
use shledy_intelligence_r03::model::*;
use shledy_intelligence_r03::parse::parse_file;
use shledy_intelligence_r03::Engine;

fn describe(pf: &ParsedFile) -> String {
    let defs: Vec<String> = pf
        .defs
        .iter()
        .map(|d| {
            format!(
                "{:?} {} qual={:?} L{}-{} h={}:{} test={}",
                d.kind, d.name, d.qual, d.start_line, d.end_line, d.header_line, d.header_col, d.is_test
            )
        })
        .collect();
    let imps: Vec<String> = pf
        .imports
        .iter()
        .map(|i| {
            format!(
                "{} @{} {:?}",
                i.module,
                i.start_line,
                i.bindings.iter().map(|b| (b.local.as_str(), b.original.as_str(), b.kind)).collect::<Vec<_>>()
            )
        })
        .collect();
    let calls: Vec<String> = pf
        .calls
        .iter()
        .map(|c| format!("{} rx={:?} L{}:{} caller={:?}", c.callee, c.receiver, c.line, c.col, c.caller_def))
        .collect();
    format!(
        "lang={:?} module={:?}\ndefs:\n{}\nimports:\n{}\ncalls:\n{}\ntyped: {:?}",
        pf.lang,
        pf.module_name,
        defs.join("\n"),
        imps.join("\n"),
        calls.join("\n"),
        pf.typed_vars
    )
}

fn got<'a>(pf: &'a ParsedFile, name: &str) -> &'a Def {
    pf.defs
        .iter()
        .find(|d| d.name == name)
        .unwrap_or_else(|| panic!("missing def {name:?}\n{}", describe(pf)))
}

fn def_names(pf: &ParsedFile) -> Vec<&str> {
    pf.defs.iter().map(|d| d.name.as_str()).collect()
}

fn has_call(pf: &ParsedFile, callee: &str, receiver: Option<&str>) -> bool {
    pf.calls.iter().any(|c| c.callee == callee && c.receiver.as_deref() == receiver)
}

fn call<'a>(pf: &'a ParsedFile, callee: &str, receiver: Option<&str>) -> &'a CallSite {
    pf.calls
        .iter()
        .find(|c| c.callee == callee && c.receiver.as_deref() == receiver)
        .unwrap_or_else(|| panic!("missing call {callee:?} receiver {receiver:?}\n{}", describe(pf)))
}

fn has_typed(pf: &ParsedFile, name: &str, ty: &str) -> bool {
    pf.typed_vars.iter().any(|(n, t)| n == name && t == ty)
}

fn caller_name(pf: &ParsedFile, callee: &str, receiver: Option<&str>) -> Option<String> {
    let c = call(pf, callee, receiver);
    c.caller_def.and_then(|i| pf.defs.get(i)).map(|d| d.name.clone())
}

const CS_MAIN: &str = r#"using System;
using System.Collections.Generic;
using Billing.Core;
using static Billing.MathUtil;
using LedgerAlias = Billing.Core.Ledger;

namespace Billing.Services;

public class InvoiceService
{
    private readonly LedgerAlias _ledger = new LedgerAlias();
    public InvoiceService(LedgerAlias ledger) { _ledger = ledger; }
    public decimal Total { get; private set; }
    public int Square(int x) => x * x;
    public async Task<Invoice> ComputeAsync(Order order, int retries)
    {
        var invoice = new Invoice();
        var helper = new Billing.Helper();
        order.Validate();
        this._ledger.Post(invoice);
        helper.Assist();
        return invoice;
    }
    [Fact]
    public void TestCompute()
    {
        var svc = new InvoiceService(null);
        svc.ComputeAsync(new Order(), 1);
    }
}
"#;

const CS_CORE: &str = r#"namespace Billing.Core
{
    public struct Money
    {
        public decimal Amount;
        public decimal Add(decimal x) { return Amount + x; }
    }
    public interface ILedger
    {
        void Post(Invoice i);
    }
    public enum Status { Open, Closed }
    public record Invoice(Guid Id);
}
"#;

#[test]
fn cs_definitions_imports_calls_and_tests() {
    let pf = parse_file("src/Billing/InvoiceService.cs", CS_MAIN);
    assert_eq!(pf.lang, Lang::CSharp);
    let names = def_names(&pf);
    for expected in ["Billing.Services", "InvoiceService", "ComputeAsync", "TestCompute", "Square", "Total", "_ledger"] {
        assert!(names.contains(&expected), "missing {expected}\n{}", describe(&pf));
    }
    // File-scoped namespace.
    let ns1 = got(&pf, "Billing.Services");
    assert_eq!(ns1.kind, DefKind::Module);
    assert_eq!((ns1.start_line, ns1.end_line), (7, 7));
    // Types and their namespace qualifiers.
    let svc = got(&pf, "InvoiceService");
    assert_eq!(svc.kind, DefKind::Class);
    assert_eq!(svc.qual.as_deref(), Some("Billing.Services"));
    assert_eq!((svc.start_line, svc.end_line), (9, 30));
    // Members: owner qual is the simple class name.
    let compute = got(&pf, "ComputeAsync");
    assert_eq!(compute.kind, DefKind::Method);
    assert_eq!(compute.qual.as_deref(), Some("InvoiceService"));
    assert_eq!((compute.start_line, compute.end_line, compute.header_line), (15, 23, 15));
    let ctor_def = pf
        .defs
        .iter()
        .find(|d| d.name == "InvoiceService" && d.kind == DefKind::Method)
        .unwrap_or_else(|| panic!("missing ctor\n{}", describe(&pf)));
    assert_eq!(ctor_def.qual.as_deref(), Some("InvoiceService"));
    assert_eq!(ctor_def.start_line, 12);
    let square = got(&pf, "Square");
    assert_eq!(square.kind, DefKind::Method);
    assert_eq!((square.start_line, square.end_line), (14, 14));
    let total = got(&pf, "Total");
    assert_eq!(total.kind, DefKind::Variable);
    assert_eq!(total.qual.as_deref(), Some("InvoiceService"));
    assert_eq!((total.start_line, total.end_line), (13, 13));
    let ledger = got(&pf, "_ledger");
    assert_eq!(ledger.kind, DefKind::Variable);
    assert_eq!(ledger.qual.as_deref(), Some("InvoiceService"));
    // Test attribute on the method only.
    assert!(got(&pf, "TestCompute").is_test);
    assert!(!compute.is_test);
    assert!(!square.is_test);
    // Imports.
    let mods: Vec<&str> = pf.imports.iter().map(|i| i.module.as_str()).collect();
    assert_eq!(
        mods,
        vec!["System", "System.Collections.Generic", "Billing.Core", "Billing.MathUtil", "Billing.Core.Ledger"],
        "{}",
        describe(&pf)
    );
    for imp in &pf.imports[..4] {
        assert_eq!(imp.bindings.len(), 1);
        assert_eq!(imp.bindings[0].kind, ImportKind::Glob);
    }
    // `using static` is marked with original "static"; plain namespace usings use "*".
    assert_eq!(pf.imports[0].bindings[0].original, "*");
    assert_eq!(pf.imports[3].bindings[0].original, "static");
    let alias = &pf.imports[4];
    assert_eq!(alias.bindings[0].kind, ImportKind::Named);
    assert_eq!(alias.bindings[0].local, "LedgerAlias");
    assert_eq!(alias.bindings[0].original, "Ledger");
    // Calls with receivers and caller attribution.
    assert!(has_call(&pf, "Validate", Some("order")), "{}", describe(&pf));
    assert!(has_call(&pf, "Post", Some("this._ledger")), "{}", describe(&pf));
    assert!(has_call(&pf, "Assist", Some("helper")), "{}", describe(&pf));
    assert!(has_call(&pf, "Invoice", None), "{}", describe(&pf));
    assert!(has_call(&pf, "Helper", Some("Billing")), "{}", describe(&pf));
    assert!(has_call(&pf, "InvoiceService", None), "{}", describe(&pf));
    assert!(has_call(&pf, "ComputeAsync", Some("svc")), "{}", describe(&pf));
    assert!(has_call(&pf, "Order", None), "{}", describe(&pf));
    assert!(has_call(&pf, "LedgerAlias", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "Validate", Some("order")), Some("ComputeAsync".into()));
    assert_eq!(caller_name(&pf, "Post", Some("this._ledger")), Some("ComputeAsync".into()));
    assert_eq!(caller_name(&pf, "ComputeAsync", Some("svc")), Some("TestCompute".into()));
    assert_eq!(caller_name(&pf, "LedgerAlias", None), None);
    // Typed variable hints.
    for (n, t) in [
        ("_ledger", "LedgerAlias"),
        ("ledger", "LedgerAlias"),
        ("order", "Order"),
        ("invoice", "Invoice"),
        ("helper", "Billing.Helper"),
        ("svc", "InvoiceService"),
    ] {
        assert!(has_typed(&pf, n, t), "missing typed var {n}: {t}\n{}", describe(&pf));
    }

    // Block namespaces, structs, interfaces, enums and records in a second file.
    let core = parse_file("src/Billing/Core.cs", CS_CORE);
    let cnames = def_names(&core);
    for expected in ["Billing.Core", "Money", "Add", "ILedger", "Post", "Status", "Invoice"] {
        assert!(cnames.contains(&expected), "missing {expected}\n{}", describe(&core));
    }
    let ns2 = got(&core, "Billing.Core");
    assert_eq!(ns2.kind, DefKind::Module);
    assert_eq!((ns2.start_line, ns2.end_line), (1, 14));
    let money = got(&core, "Money");
    assert_eq!(money.kind, DefKind::Struct);
    assert_eq!(money.qual.as_deref(), Some("Billing.Core"));
    assert_eq!((money.start_line, money.end_line), (3, 7));
    let add = got(&core, "Add");
    assert_eq!(add.kind, DefKind::Method);
    assert_eq!(add.qual.as_deref(), Some("Money"));
    let il = got(&core, "ILedger");
    assert_eq!(il.kind, DefKind::Interface);
    assert_eq!(il.qual.as_deref(), Some("Billing.Core"));
    assert_eq!((il.start_line, il.end_line), (8, 11));
    let post = got(&core, "Post");
    assert_eq!(post.kind, DefKind::Method);
    assert_eq!(post.qual.as_deref(), Some("ILedger"));
    assert_eq!((post.start_line, post.end_line), (10, 10));
    assert_eq!(got(&core, "Status").kind, DefKind::Enum);
    assert_eq!(got(&core, "Status").qual.as_deref(), Some("Billing.Core"));
    let inv = got(&core, "Invoice");
    assert_eq!(inv.kind, DefKind::Class);
    assert_eq!(inv.qual.as_deref(), Some("Billing.Core"));
    assert_eq!((inv.start_line, inv.end_line), (13, 13));
    // Record primary constructor parameters and interface parameters become type hints.
    assert!(has_typed(&core, "Id", "Guid"), "{}", describe(&core));
    assert!(has_typed(&core, "i", "Invoice"), "{}", describe(&core));
    // Builtin types are not recorded as hints.
    assert!(!pf.typed_vars.iter().any(|(n, _)| n == "retries" || n == "Amount"));
    assert!(!pf.typed_vars.iter().any(|(_, t)| t == "int" || t == "decimal" || t == "Guid"));
}
#[test]
fn cs_test_attributes_files_and_records() {
    let attrs_src = r#"using Xunit;
namespace Billing.Tests;

public class Sample
{
    [Fact]
    public void FactOne() { }
    [Theory]
    [InlineData(1)]
    public void TheoryOne(int x) { }
    [Xunit.Fact]
    public void QualifiedFact() { }
    [TestMethod]
    public void MstestOne() { }
    [DataTestMethod]
    public void DataOne() { }
    [NUnit.Framework.Test]
    public void NUnitOne() { }
    [Obsolete("old")]
    public void NotATest() { }
    [Fact(DisplayName = "x")]
    public async Task<int> AsyncFact() { return 1; }
    public int Helper(int x) => x + 1;
}
"#;
    let pf = parse_file("src/Billing/Sample.cs", attrs_src);
    for t in ["FactOne", "TheoryOne", "QualifiedFact", "MstestOne", "DataOne", "NUnitOne", "AsyncFact"] {
        assert!(got(&pf, t).is_test, "{t} should be a test\n{}", describe(&pf));
    }
    for nt in ["NotATest", "Helper"] {
        assert!(!got(&pf, nt).is_test, "{nt} should not be a test\n{}", describe(&pf));
    }
    // Calls in attribute arguments are not recorded as calls.
    assert!(!has_call(&pf, "InlineData", None), "{}", describe(&pf));
    assert!(!has_call(&pf, "Fact", None), "{}", describe(&pf));
    // InlineData attribute-only line must not leak "test" to following? Theory does mark.

    // Path heuristics for C#.
    let body = "public class Whatever\n{\n    public void DoWork() { }\n}\n";
    for (path, want_test) in [
        ("tests/Billing/AnyName.cs", true),
        ("src/Billing/OrderTest.cs", true),
        ("src/Billing/OrderTests.cs", true),
        ("src/Billing/TestHelper.cs", true),
        ("src/Billing/Contest.cs", false),
        ("src/Billing/Helper.cs", false),
    ] {
        let pf = parse_file(path, body);
        assert_eq!(got(&pf, "DoWork").is_test, want_test, "path {path}\n{}", describe(&pf));
    }
    // Records and primary constructors.
    let rec_src = r#"namespace Shop;
public record Order(Guid Id, Customer Customer);
public record struct Point(int X, int Y);
public record class Invoice(int Id)
{
    public decimal Total() => 0;
}
"#;
    let pf = parse_file("src/Shop/Records.cs", rec_src);
    assert_eq!(got(&pf, "Order").kind, DefKind::Class);
    assert_eq!(got(&pf, "Point").kind, DefKind::Struct);
    assert_eq!(got(&pf, "Invoice").kind, DefKind::Class);
    let total = got(&pf, "Total");
    assert_eq!(total.kind, DefKind::Method);
    assert_eq!(total.qual.as_deref(), Some("Invoice"));
    assert!(has_typed(&pf, "Customer", "Customer"), "record primary ctor param hint\n{}", describe(&pf));
    assert!(has_typed(&pf, "Id", "Guid"), "{}", describe(&pf));
    // First base class of a file's primary type is exposed via ParsedFile::bases.
    let installed = "public class Derived : Base<string>, IDisposable\n{\n    public void Dispose() { }\n}\n";
    let pf = parse_file("src/Derived.cs", installed);
    assert_eq!(pf.bases, vec!["Base".to_string()], "{}", describe(&pf));
    assert_eq!(got(&pf, "Dispose").qual.as_deref(), Some("Derived"));
    assert!(got(&pf, "Dispose").is_test == false);
}

#[test]
fn cs_decoys_in_comments_strings_and_doc_comments() {
    let src = r#"// class Fake { void Nope() { fakeCall(); } }
/* [Fact] public void Nope2() {} */
namespace Real;
public class Genuine
{
    private const string Decoy = "class Fake2 { void Nope2() {} } fakeCall();";
    private const string Verb = @"[Fact] public void Nope3() {} fakeCall2();";
    private const string Raw = """
        public class Fake3 { public void Nope3() {} }
        fakeCall3();
        """;
    /// <summary>public void DocFake() { fakeCall4(); }</summary>
    public void Actual()
    {
        /* fakeCall5(); */
        var s = "fakeCall6()";
        this.Helper();
    }
}
"#;
    let pf = parse_file("src/Real.cs", src);
    let names = def_names(&pf);
    for decoy in ["Fake", "Nope", "Nope2", "Nope3", "DocFake", "Fake2", "Fake3"] {
        assert!(!names.contains(&decoy), "decoy definition {decoy}\n{}", describe(&pf));
    }
    for decoy in ["fakeCall", "fakeCall2", "fakeCall3", "fakeCall4", "fakeCall5", "fakeCall6"] {
        assert!(!has_call(&pf, decoy, None), "decoy call {decoy}\n{}", describe(&pf));
    }
    let actual = got(&pf, "Actual");
    assert!(!actual.is_test);
    assert!(has_call(&pf, "Helper", Some("this")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "Helper", Some("this")), Some("Actual".into()));
    // Fields with string initializers are still real variables, not types.
    assert!(names.contains(&"Decoy"));
    assert!(names.contains(&"Verb"));
    assert!(names.contains(&"Raw"));
}

#[test]
fn cs_typed_vars_declarations_generics_and_new_expressions() {
    let src = r#"using System.Collections.Generic;
namespace Shop;
public class Checkout
{
    private Ledger _ledger = new Ledger();
    private List<Order> _orders;
    public void Run(Order order, List<Item> items)
    {
        var invoice = new Invoice();
        var helper = new Shop.Helper();
        Order target = new(1);
        Customer customer = new Customer();
        _ledger = new Ledger();
        foreach (Order o in orders) { o.Touch(); }
        order.Touch();
    }
}
"#;
    let pf = parse_file("src/Shop/Checkout.cs", src);
    for (n, t) in [
        ("_ledger", "Ledger"),
        ("_orders", "List"),
        ("order", "Order"),
        ("items", "List"),
        ("invoice", "Invoice"),
        ("helper", "Shop.Helper"),
        ("target", "Order"),
        ("customer", "Customer"),
        ("o", "Order"),
    ] {
        assert!(has_typed(&pf, n, t), "missing typed var {n}: {t}\n{}", describe(&pf));
    }
    // Target-typed `new(1)` must not create a call named "new".
    assert!(!has_call(&pf, "new", None));
    assert!(has_call(&pf, "Touch", Some("o")));
    assert_eq!(caller_name(&pf, "Touch", Some("o")), Some("Run".into()));
    assert_eq!(caller_name(&pf, "Touch", Some("order")), Some("Run".into()));
    // `new(1)` is not a call, but `new Customer()` is.
    assert!(has_call(&pf, "Customer", None));
}

const JAVA_MAIN: &str = r#"package com.acme.billing;

import java.util.List;
import com.acme.model.Order;
import com.acme.util.*;
import static com.acme.math.Money.round;
import static com.acme.math.Money.*;

public class InvoiceService implements Service
{
    private final Ledger ledger;
    private static final int MAX_RETRIES = 3;

    public InvoiceService(Ledger ledger)
    {
        this.ledger = ledger;
    }

    public <T extends Order> List<T> filter(List<T> orders, T seed) throws IOException
    {
        var invoice = new Invoice();
        Order first = orders.get(0);
        first.validate();
        this.ledger.post(invoice);
        return orders;
    }

    public int square(int x)
    {
        return x * x;
    }

    abstract static class Helper
    {
        void assist()
        {
            first.retry();
        }
    }
}

interface Service
{
    void run();
}

enum Status { OPEN, CLOSED }

record Money(int amount)
{
    public int doubled() { return amount * 2; }
}

@interface MyAnno
{
    String value();
}
"#;

#[test]
fn java_package_imports_types_members_calls() {
    let pf = parse_file("src/main/java/com/acme/billing/InvoiceService.java", JAVA_MAIN);
    assert_eq!(pf.lang, Lang::Java);
    assert_eq!(pf.module_name.as_deref(), Some("com.acme.billing"));
    let names = def_names(&pf);
    for expected in [
        "com.acme.billing", "InvoiceService", "filter", "square", "Helper", "assist", "ledger",
        "MAX_RETRIES", "Service", "run", "Status", "Money", "doubled", "MyAnno", "value",
    ] {
        assert!(names.contains(&expected), "missing {expected}\n{}", describe(&pf));
    }
    // Package module def and module_name.
    let pkg = got(&pf, "com.acme.billing");
    assert_eq!(pkg.kind, DefKind::Module);
    assert_eq!(pkg.start_line, 1);
    // Types: top-level qual None (package in module_name), nested qual outer type.
    let svc = got(&pf, "InvoiceService");
    assert_eq!(svc.kind, DefKind::Class);
    assert_eq!(svc.qual, None);
    assert_eq!((svc.start_line, svc.end_line), (9, 40));
    let helper = got(&pf, "Helper");
    assert_eq!(helper.kind, DefKind::Class);
    assert_eq!(helper.qual.as_deref(), Some("InvoiceService"));
    assert_eq!((helper.start_line, helper.end_line), (33, 39));
    assert_eq!(got(&pf, "Service").kind, DefKind::Interface);
    assert_eq!(got(&pf, "Service").qual, None);
    assert_eq!(got(&pf, "Status").kind, DefKind::Enum);
    assert_eq!(got(&pf, "Money").kind, DefKind::Class);
    assert_eq!(got(&pf, "MyAnno").kind, DefKind::Interface);
    // Members.
    let filter = got(&pf, "filter");
    assert_eq!(filter.kind, DefKind::Method);
    assert_eq!(filter.qual.as_deref(), Some("InvoiceService"));
    assert_eq!((filter.start_line, filter.end_line, filter.header_line), (19, 26, 19));
    let ctor = pf
        .defs
        .iter()
        .find(|d| d.name == "InvoiceService" && d.kind == DefKind::Method)
        .unwrap_or_else(|| panic!("missing ctor\n{}", describe(&pf)));
    assert_eq!(ctor.qual.as_deref(), Some("InvoiceService"));
    assert_eq!(ctor.start_line, 14);
    let square = got(&pf, "square");
    assert_eq!(square.qual.as_deref(), Some("InvoiceService"));
    let assist = got(&pf, "assist");
    assert_eq!(assist.kind, DefKind::Method);
    assert_eq!(assist.qual.as_deref(), Some("Helper"));
    let run = got(&pf, "run");
    assert_eq!(run.kind, DefKind::Method);
    assert_eq!(run.qual.as_deref(), Some("Service"));
    assert_eq!((run.start_line, run.end_line), (44, 44));
    let doubled = got(&pf, "doubled");
    assert_eq!(doubled.qual.as_deref(), Some("Money"));
    let value = got(&pf, "value");
    assert_eq!(value.qual.as_deref(), Some("MyAnno"));
    let ledger = got(&pf, "ledger");
    assert_eq!(ledger.kind, DefKind::Variable);
    assert_eq!(ledger.qual.as_deref(), Some("InvoiceService"));
    let maxr = got(&pf, "MAX_RETRIES");
    assert_eq!(maxr.kind, DefKind::Constant);
    // Imports.
    let imps: Vec<(&str, &str, &str, ImportKind)> = pf
        .imports
        .iter()
        .map(|i| {
            let b = &i.bindings[0];
            (i.module.as_str(), b.local.as_str(), b.original.as_str(), b.kind)
        })
        .collect();
    assert_eq!(
        imps,
        vec![
            ("java.util.List", "List", "List", ImportKind::Named),
            ("com.acme.model.Order", "Order", "Order", ImportKind::Named),
            ("com.acme.util", "*", "*", ImportKind::Glob),
            ("com.acme.math.Money", "round", "round", ImportKind::Named),
            ("com.acme.math.Money", "*", "*", ImportKind::Glob),
        ],
        "{}",
        describe(&pf)
    );
    // Calls.
    assert!(has_call(&pf, "get", Some("orders")), "{}", describe(&pf));
    assert!(has_call(&pf, "validate", Some("first")), "{}", describe(&pf));
    assert!(has_call(&pf, "post", Some("this.ledger")), "{}", describe(&pf));
    assert!(has_call(&pf, "Invoice", None), "{}", describe(&pf));
    assert!(has_call(&pf, "retry", Some("first")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "get", Some("orders")), Some("filter".into()));
    assert_eq!(caller_name(&pf, "post", Some("this.ledger")), Some("filter".into()));
    assert_eq!(caller_name(&pf, "retry", Some("first")), Some("assist".into()));
    // Typed vars.
    for (n, t) in [
        ("ledger", "Ledger"),
        ("orders", "List"),
        ("seed", "T"),
        ("invoice", "Invoice"),
        ("first", "Order"),
    ] {
        assert!(has_typed(&pf, n, t), "missing typed var {n}: {t}\n{}", describe(&pf));
    }
    assert!(!pf.typed_vars.iter().any(|(_, t)| t == "int"));
}

#[test]
fn java_test_annotations_and_paths() {
    let src = r#"package com.acme;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.api.RepeatedTest;

public class Calculator
{
    @Test
    public void addsNumbers()
    {
        add(1, 2);
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    public void parameterized(int x)
    {
        add(x, 1);
    }

    @RepeatedTest(3)
    public void repeated()
    {
        add(0, 0);
    }

    @org.junit.jupiter.api.Test
    public void qualified()
    {
        add(1, 1);
    }

    @org.junit.Test
    public void legacy()
    {
        add(2, 2);
    }

    @Deprecated
    public void helperOne()
    {
        add(3, 3);
    }

    public void helperTwo()
    {
        add(4, 4);
    }
}
"#;
    let pf = parse_file("src/main/java/com/acme/Calculator.java", src);
    for t in ["addsNumbers", "parameterized", "repeated", "qualified", "legacy"] {
        assert!(got(&pf, t).is_test, "{t} should be a test\n{}", describe(&pf));
    }
    for nt in ["helperOne", "helperTwo"] {
        assert!(!got(&pf, nt).is_test, "{nt} should not be a test\n{}", describe(&pf));
    }
    assert!(has_call(&pf, "add", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "add", None), Some("addsNumbers".into()));
    // Test path/file-name heuristics.
    let body = "class Whatever\n{\n    void work()\n    {\n        verify();\n    }\n}\n";
    for (path, want_test) in [
        ("src/test/java/com/acme/Whatever.java", true),
        ("src/main/java/com/acme/OrderTest.java", true),
        ("src/main/java/com/acme/OrderIT.java", true),
        ("src/main/java/com/acme/Contest.java", false),
        ("src/main/java/com/acme/Helper.java", false),
    ] {
        let pf = parse_file(path, body);
        assert_eq!(got(&pf, "work").is_test, want_test, "path {path}\n{}", describe(&pf));
    }
}

#[test]
fn java_decoys_in_comments_strings_and_text_blocks() {
    let src = r#"package real;
// class Fake { void nope() { fakeCall(); } }
/* @Test public void nope2() { fakeCall2(); } */
public class Genuine
{
    String s = "class Fake2 { void nope3() {} } fakeCall3()";
    String tb = """
        @Test public void nope4() {}
        fakeCall4();
        """;
    char c = '\n';
    /// not java
    void actual()
    {
        String x = "fakeCall5()";
        realCall();
    }
}
"#;
    let pf = parse_file("src/real/Genuine.java", src);
    let names = def_names(&pf);
    for decoy in ["Fake", "nope", "nope2", "nope3", "nope4", "Fake2"] {
        assert!(!names.contains(&decoy), "decoy def {decoy}\n{}", describe(&pf));
    }
    for decoy in ["fakeCall", "fakeCall2", "fakeCall3", "fakeCall4", "fakeCall5"] {
        assert!(!has_call(&pf, decoy, None), "decoy call {decoy}\n{}", describe(&pf));
    }
    let actual = got(&pf, "actual");
    assert!(!actual.is_test);
    assert!(has_call(&pf, "realCall", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "realCall", None), Some("actual".into()));
    assert!(names.contains(&"s") && names.contains(&"tb") && names.contains(&"c"));
}

#[test]
fn java_typed_vars_locals_foreach_catch_and_generics() {
    let src = r#"package a.b;
import java.util.ArrayList;
class C {
    void m(Order seed) {
        var foo = new Foo();
        Order target = new Order();
        var list = new ArrayList<Order>();
        foo.run();
        target.run();
        for (Order o : rows) { o.run(); }
        try { work(); } catch (IOException e) { e.report(); }
    }
}
"#;
    let pf = parse_file("src/a/b/C.java", src);
    for (n, t) in [
        ("seed", "Order"),
        ("foo", "Foo"),
        ("target", "Order"),
        ("list", "ArrayList"),
        ("o", "Order"),
        ("e", "IOException"),
    ] {
        assert!(has_typed(&pf, n, t), "missing typed var {n}: {t}\n{}", describe(&pf));
    }
    assert!(has_call(&pf, "run", Some("foo")));
    assert!(has_call(&pf, "run", Some("target")));
    assert!(has_call(&pf, "run", Some("o")));
    assert!(has_call(&pf, "work", None));
    assert!(has_call(&pf, "report", Some("e")));
    assert!(has_call(&pf, "ArrayList", None));
    assert_eq!(caller_name(&pf, "work", None), Some("m".into()));
    assert_eq!(caller_name(&pf, "report", Some("e")), Some("m".into()));
}

const CPP_MAIN: &str = r#"#include <vector>
#include "billing/ledger.hpp"
#define MAX(a, b) ((a) > (b) ? (a) : (b))
using namespace billing::core;
using LedgerPtr = billing::Ledger;

namespace billing
{
namespace core
{
class Ledger
{
public:
    Ledger(int id) : id_(id) {}
    ~Ledger() {}
    void post(int amount);
    int total() const { return total_; }
    int compute(int a, int b) const noexcept;
    static Ledger* create(int id) { return new Ledger(id); }
private:
    int id_;
    int total_ = 0;
};

void Ledger::post(int amount)
{
    total_ += amount;
    this->audit(amount);
    helper(amount);
}

int Ledger::compute(int a, int b) const noexcept
{
    return a + b;
}

template <typename T>
T max_value(T a, T b)
{
    return a > b ? a : b;
}

inline namespace v1
{
    struct Audit
    {
        int count;
    };
}

} // namespace core
} // namespace billing

int free_helper(int x) { return x + 1; }
"#;

#[test]
fn cpp_namespaces_types_members_imports_and_calls() {
    let pf = parse_file("src/billing/ledger.cpp", CPP_MAIN);
    assert_eq!(pf.lang, Lang::Cpp);
    let names = def_names(&pf);
    for expected in [
        "billing", "billing::core", "billing::core::v1", "Ledger", "post", "total", "compute",
        "create", "~Ledger", "id_", "total_", "max_value", "Audit", "count", "free_helper", "MAX",
    ] {
        assert!(names.contains(&expected), "missing {expected}\n{}", describe(&pf));
    }
    // Namespaces.
    let b = got(&pf, "billing");
    assert_eq!(b.kind, DefKind::Module);
    assert_eq!((b.start_line, b.end_line), (7, 52));
    let core = got(&pf, "billing::core");
    assert_eq!(core.kind, DefKind::Module);
    assert_eq!((core.start_line, core.end_line), (9, 51));
    let v1 = got(&pf, "billing::core::v1");
    assert_eq!(v1.kind, DefKind::Module);
    assert_eq!((v1.start_line, v1.end_line), (43, 49));
    // Types.
    let ledger = got(&pf, "Ledger");
    assert_eq!(ledger.kind, DefKind::Class);
    assert_eq!(ledger.qual.as_deref(), Some("billing::core"));
    assert_eq!((ledger.start_line, ledger.end_line), (11, 23));
    let audit = got(&pf, "Audit");
    assert_eq!(audit.kind, DefKind::Struct);
    assert_eq!(audit.qual.as_deref(), Some("billing::core::v1"));
    assert_eq!((audit.start_line, audit.end_line), (45, 48));
    // Methods and declaration/definition dedupe (post/compute declared in class, defined out-of-line).
    let post = got(&pf, "post");
    assert_eq!(post.kind, DefKind::Method);
    assert_eq!(post.qual.as_deref(), Some("Ledger"));
    assert_eq!((post.start_line, post.end_line), (25, 30));
    assert_eq!(pf.defs.iter().filter(|d| d.name == "post" && d.kind == DefKind::Method).count(), 1);
    let compute = got(&pf, "compute");
    assert_eq!(compute.qual.as_deref(), Some("Ledger"));
    assert_eq!((compute.start_line, compute.end_line), (32, 35));
    assert_eq!(pf.defs.iter().filter(|d| d.name == "compute" && d.kind == DefKind::Method).count(), 1);
    let total = got(&pf, "total");
    assert_eq!(total.qual.as_deref(), Some("Ledger"));
    assert_eq!((total.start_line, total.end_line), (17, 17));
    let create = got(&pf, "create");
    assert_eq!(create.qual.as_deref(), Some("Ledger"));
    assert_eq!((create.start_line, create.end_line), (19, 19));
    let ctor = pf
        .defs
        .iter()
        .find(|d| d.name == "Ledger" && d.kind == DefKind::Method)
        .unwrap_or_else(|| panic!("missing ctor\n{}", describe(&pf)));
    assert_eq!(ctor.qual.as_deref(), Some("Ledger"));
    assert_eq!((ctor.start_line, ctor.end_line), (14, 14));
    let dt = got(&pf, "~Ledger");
    assert_eq!(dt.kind, DefKind::Method);
    assert_eq!(dt.qual.as_deref(), Some("Ledger"));
    assert_eq!((dt.start_line, dt.end_line), (15, 15));
    // Fields / constants.
    let idf = got(&pf, "id_");
    assert_eq!(idf.kind, DefKind::Variable);
    assert_eq!(idf.qual.as_deref(), Some("Ledger"));
    assert_eq!(got(&pf, "total_").kind, DefKind::Variable);
    assert_eq!(got(&pf, "count").kind, DefKind::Variable);
    assert_eq!(got(&pf, "count").qual.as_deref(), Some("Audit"));
    // Free functions and macro.
    let maxv = got(&pf, "max_value");
    assert_eq!(maxv.kind, DefKind::Function);
    assert_eq!(maxv.qual, None);
    assert_eq!((maxv.start_line, maxv.end_line), (38, 41));
    let fh = got(&pf, "free_helper");
    assert_eq!(fh.kind, DefKind::Function);
    assert_eq!((fh.start_line, fh.end_line), (54, 54));
    let maxm = got(&pf, "MAX");
    assert_eq!(maxm.kind, DefKind::Macro);
    assert!(!maxm.is_test);
    // Imports.
    let imps: Vec<(&str, &str, &str, ImportKind)> = pf
        .imports
        .iter()
        .map(|i| {
            let b0 = &i.bindings[0];
            (i.module.as_str(), b0.local.as_str(), b0.original.as_str(), b0.kind)
        })
        .collect();
    assert_eq!(
        imps,
        vec![
            ("<vector>", "*", "*", ImportKind::Glob),
            ("billing/ledger.hpp", "*", "*", ImportKind::Glob),
            ("billing::core", "*", "*", ImportKind::Glob),
            ("billing::Ledger", "LedgerPtr", "Ledger", ImportKind::Named),
        ],
        "{}",
        describe(&pf)
    );
    // Calls.
    assert!(has_call(&pf, "audit", Some("this")), "{}", describe(&pf));
    assert!(has_call(&pf, "helper", None), "{}", describe(&pf));
    assert!(has_call(&pf, "Ledger", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "audit", Some("this")), Some("post".into()));
    assert_eq!(caller_name(&pf, "helper", None), Some("post".into()));
    assert_eq!(caller_name(&pf, "Ledger", None), Some("create".into()));
    // Typed vars from params/fields.
    assert!(has_typed(&pf, "id", "int") == false);
    assert!(!has_call(&pf, "post", None), "post called nowhere\n{}", describe(&pf));
}

#[test]
fn cpp_test_blocks_and_test_file_heuristics() {
    let src = r#"#include <gtest/gtest.h>
#include <catch2/catch.hpp>

int add(int a, int b) { return a + b; }

TEST(MathTest, Adds)
{
    EXPECT_EQ(add(1, 2), 3);
    ASSERT_EQ(3, add(2, 1));
}

TEST_F(Fixture, Works)
{
    add(1, 1);
}

TEST_P(Param, Values)
{
    add(2, 2);
}

TEST_CASE("ledger adds entry")
{
    add(1, 2);
}

SCENARIO("ledger rejects overdraft")
{
    add(0, 0);
}
"#;
    let pf = parse_file("src/math.cpp", src);
    let add = got(&pf, "add");
    assert_eq!(add.kind, DefKind::Function);
    assert!(!add.is_test);
    assert_eq!((add.start_line, add.end_line), (4, 4));
    for (name, s, e) in [
        ("MathTest.Adds", 6u32, 10u32),
        ("Fixture.Works", 12, 15),
        ("Param.Values", 17, 20),
        ("ledger adds entry", 22, 25),
        ("ledger rejects overdraft", 27, 30),
    ] {
        let d = got(&pf, name);
        assert!(d.is_test, "{name} should be a test\n{}", describe(&pf));
        assert_eq!(d.kind, DefKind::Function);
        assert_eq!((d.start_line, d.end_line), (s, e), "{name}\n{}", describe(&pf));
    }
    assert_eq!(caller_name(&pf, "EXPECT_EQ", None), Some("MathTest.Adds".into()));
    assert_eq!(caller_name(&pf, "add", None), Some("MathTest.Adds".into()));
    assert_eq!(caller_name(&pf, "ASSERT_EQ", None), Some("MathTest.Adds".into()));
    assert_eq!(caller_name(&pf, "add", None), Some("MathTest.Adds".into()));
    // All blocks share callee "add"; attribution must follow the enclosing block.
    let add_callers: Vec<String> = pf
        .calls
        .iter()
        .filter(|c| c.callee == "add")
        .filter_map(|c| c.caller_def.and_then(|i| pf.defs.get(i)).map(|d| d.name.clone()))
        .collect();
    for want in ["MathTest.Adds", "Fixture.Works", "Param.Values", "ledger adds entry", "ledger rejects overdraft"] {
        assert!(add_callers.iter().any(|x| x == want), "missing caller {want}: {add_callers:?}\n{}", describe(&pf));
    }
    // Header path heuristic and test-named paths.
    let tsrc = "int compute_total(int a, int b)\n{\n    return a + b;\n}\nvoid assert_helper() { compute_total(1, 2); }\n";
    let pf = parse_file("tests/order_test.cpp", tsrc);
    assert!(got(&pf, "compute_total").is_test, "{}", describe(&pf));
    assert!(got(&pf, "assert_helper").is_test, "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "compute_total", None), Some("assert_helper".into()));
    let pf = parse_file("src/order_test.cpp", tsrc);
    assert!(got(&pf, "compute_total").is_test, "{}", describe(&pf));
    let pf = parse_file("src/order.cpp", tsrc);
    assert!(!got(&pf, "compute_total").is_test, "{}", describe(&pf));
    let hsrc = "int helper_proto(int x);\n";
    let pf = parse_file("include/order_test.hpp", hsrc);
    let hp = got(&pf, "helper_proto");
    assert_eq!(hp.kind, DefKind::Function);
    assert!(hp.is_test, "{}", describe(&pf));
    // A prototype in a non-test header is still a definition for header files.
    let pf = parse_file("include/order.hpp", hsrc);
    assert_eq!(got(&pf, "helper_proto").kind, DefKind::Function);
    // Prototype in a .cpp is skipped when not defined.
    let pf = parse_file("src/order.cpp", "int helper_proto(int x);\n");
    assert!(!def_names(&pf).contains(&"helper_proto"), "{}", describe(&pf));
}

#[test]
fn cpp_decoys_in_comments_strings_raw_strings_and_macros() {
    let src = r#"// #include "fake.hpp"
/* class Fake { void nope() {} }; */
#include "real/path.hpp" // class Fake2 {}
const char* raw = R"tag(
class Fake3 { void nope3() {} };
fake_call();
)tag";
const char* s = "class Fake4 { void nope4() {} }; fakeStr();";
#define MACRO(x) /* fakeMacroCall() */ real_macro(x)
int real_fn()
{
    real_target();
    return 0;
}
"#;
    let pf = parse_file("src/real.cpp", src);
    let names = def_names(&pf);
    for decoy in ["Fake", "nope", "nope3", "nope4", "Fake2", "Fake3", "Fake4"] {
        assert!(!names.contains(&decoy), "decoy def {decoy}\n{}", describe(&pf));
    }
    for decoy in ["fake_call", "fakeStr", "fakeMacroCall", "nope", "nope3", "nope4"] {
        assert!(!has_call(&pf, decoy, None), "decoy call {decoy}\n{}", describe(&pf));
    }
    let mods: Vec<&str> = pf.imports.iter().map(|i| i.module.as_str()).collect();
    assert_eq!(mods, vec!["real/path.hpp"], "{}", describe(&pf));
    assert!(names.contains(&"MACRO"));
    assert!(names.contains(&"real_fn"));
    assert!(has_call(&pf, "real_target", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "real_target", None), Some("real_fn".into()));
    assert!(!has_call(&pf, "real_macro", None), "macro body calls are not code call sites");
}

#[test]
fn cpp_typed_vars_owners_operators_and_smart_pointers() {
    let src = r#"#include <memory>

namespace app
{
struct Order
{
    void validate() const;
    void touch();
};

class Service
{
public:
    Service() = default;
    ~Service() = default;
    Service& operator=(const Service& other);
    void process(const Order& order, Order* ptr, std::unique_ptr<Order> owned, std::shared_ptr<Order> shared)
    {
        Order local;
        Order* heap = new Order();
        auto created = Order();
        auto smart = std::make_unique<Order>();
        auto casted = static_cast<Order*>(ptr);
        order.validate();
        ptr->validate();
        owned->validate();
        shared->validate();
        local.validate();
        created.validate();
        smart->validate();
        casted->validate();
        this->helper();
        Service::staticHelper();
        Order temp = Order();
        temp.touch();
    }
    void helper() {}
    static void staticHelper() {}
};

void Service::operator=(const Service& other)
{
    helper();
}
}
"#;
    let pf = parse_file("src/app/service.cpp", src);
    for n in [
        "order", "ptr", "owned", "shared", "local", "heap", "created", "smart", "casted", "temp",
    ] {
        assert!(has_typed(&pf, n, "Order"), "missing typed var {n}: Order\n{}", describe(&pf));
    }
    for rx in ["order", "ptr", "owned", "shared", "local", "created", "smart", "casted"] {
        assert!(has_call(&pf, "validate", Some(rx)), "missing validate on {rx}\n{}", describe(&pf));
        assert_eq!(caller_name(&pf, "validate", Some(rx)), Some("process".into()), "rx={rx}\n{}", describe(&pf));
    }
    assert!(has_call(&pf, "helper", Some("this")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "helper", Some("this")), Some("process".into()));
    assert!(has_call(&pf, "staticHelper", Some("Service")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "staticHelper", Some("Service")), Some("process".into()));
    assert!(has_call(&pf, "touch", Some("temp")), "{}", describe(&pf));
    // Operator and defaulted special members.
    let op = pf
        .defs
        .iter()
        .find(|d| d.name == "operator=" && d.kind == DefKind::Method)
        .unwrap_or_else(|| panic!("missing operator=\n{}", describe(&pf)));
    assert_eq!(op.qual.as_deref(), Some("Service"));
    assert_eq!((op.start_line, op.end_line), (41, 44), "{}", describe(&pf));
    assert_eq!(pf.defs.iter().filter(|d| d.name == "operator=" && d.kind == DefKind::Method).count(), 1);
    let ctor = pf.defs.iter().find(|d| d.name == "Service" && d.kind == DefKind::Method && d.start_line == 14);
    assert!(ctor.is_some(), "defaulted ctor missing\n{}", describe(&pf));
    let dtor = pf.defs.iter().find(|d| d.name == "~Service" && d.kind == DefKind::Method);
    assert!(dtor.is_some(), "defaulted dtor missing\n{}", describe(&pf));
    // helper() inside operator= is attributed to operator=.
    let helper_callers: Vec<Option<String>> = pf
        .calls
        .iter()
        .filter(|c| c.callee == "helper" && c.receiver.is_none())
        .map(|c| c.caller_def.and_then(|i| pf.defs.get(i)).map(|d| d.name.clone()))
        .collect();
    assert!(helper_callers.contains(&Some("operator=".to_string())), "{helper_callers:?}\n{}", describe(&pf));
}

#[test]
fn cpp_templates_trailing_return_and_generic_calls() {
    let src = r#"namespace util
{
template <typename T>
auto identity(T value) -> T
{
    return value;
}

template <class T, class U>
T convert(U value)
{
    return helper<T>(value);
}

int caller()
{
    return identity<int>(1) + convert<int, long>(2L);
}
}
"#;
    let pf = parse_file("src/util/convert.hpp", src);
    assert_eq!(got(&pf, "util").kind, DefKind::Module);
    let id = got(&pf, "identity");
    assert_eq!(id.kind, DefKind::Function);
    assert_eq!(id.qual, None);
    assert_eq!((id.start_line, id.end_line), (4, 7));
    let cv = got(&pf, "convert");
    assert_eq!(cv.kind, DefKind::Function);
    assert_eq!((cv.start_line, cv.end_line), (10, 13));
    let caller = got(&pf, "caller");
    assert_eq!((caller.start_line, caller.end_line), (15, 18));
    // Generic call `helper<T>(value)` is recorded without the template arguments.
    assert!(has_call(&pf, "helper", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "helper", None), Some("convert".into()));
    assert!(has_call(&pf, "identity", None), "{}", describe(&pf));
    assert!(has_call(&pf, "convert", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "identity", None), Some("caller".into()));
    assert_eq!(caller_name(&pf, "convert", None), Some("caller".into()));
    // Header functions: declarations without bodies become definitions.
    let hdr = "int declared_only(int x);\nnamespace ns { void in_ns(int y); }\n";
    let pf = parse_file("include/api.hpp", hdr);
    let d = got(&pf, "declared_only");
    assert_eq!(d.kind, DefKind::Function);
    assert_eq!(d.qual, None);
}

fn collect(engine: &mut Engine, req: &Value) -> Value {
    let out = engine.collect_json(&req.to_string()).expect("request accepted");
    serde_json::from_str(&out).expect("response is JSON")
}

fn source(path: &str, revision: &str, text: &str) -> Value {
    json!({"path": path, "revision": revision, "text": text})
}

#[test]
fn engine_collects_target_definitions_for_new_languages() {
    let mut engine = Engine::new();
    let cs = "namespace Billing;\npublic class Service\n{\n    public int Compute(int x) => x + 1;\n}\n";
    let java = "package com.acme;\nclass Service {\n    int filter(int x) {\n        return x;\n    }\n}\n";
    let cpp = "class Service\n{\npublic:\n    int run(int x) { return x; }\n};\n";
    let req = json!({
        "task": "fix Compute filter run",
        "sources": [
            source("src/Service.cs", "r1", cs),
            source("src/Service.java", "r1", java),
            source("src/service.cpp", "r1", cpp),
        ],
        "targets": [
            {"path": "src/Service.cs", "symbol": "Service.Compute"},
            {"path": "src/Service.java", "symbol": "Service.filter"},
            {"path": "src/service.cpp", "symbol": "Service.run"},
        ],
        "maxBytes": 4096,
        "maxRanges": 6
    });
    let resp = collect(&mut engine, &req);
    assert_eq!(resp["backend"], "rust", "{resp}");
    let ranges = resp["ranges"].as_array().expect("ranges");
    for (path, line) in [
        ("src/Service.cs", 4u64),
        ("src/Service.java", 3),
        ("src/service.cpp", 4),
    ] {
        let found = ranges.iter().any(|r| {
            r["path"] == path
                && r["role"] == "definition"
                && r["startLine"].as_u64().unwrap() <= line
                && r["endLine"].as_u64().unwrap() >= line
        });
        assert!(found, "no definition range for {path}:{line} in {resp}");
    }
    // Stats and parse visibility.
    let stats: Value = serde_json::from_str(&engine.stats_json()).expect("stats JSON");
    assert_eq!(stats["parsed"], 3, "all three files should be parsed: {stats}");
    assert_eq!(stats["skipped_unsupported"], 0, "{stats}");
}
#[test]
fn cs_generic_methods_same_line_attributes_and_expression_properties() {
    let src = r#"using System;
namespace Billing;
public class Repo<T> where T : class
{
    private string _name = "";
    public Repo() : base() { }
    public T Find<TItem>(string id) where TItem : new()
    {
        return default(T);
    }
    [Fact] [Trait("k", "v")] public async Task<int> SameLineAsync() { return await LoadAsync(); }
    [Obsolete]
    public void NotTest() { }
    public string Name => _name;
    public int Count() => _items.Count;
}
"#;
    let pf = parse_file("src/Billing/Repo.cs", src);
    let repo = got(&pf, "Repo");
    assert_eq!(repo.kind, DefKind::Class);
    assert_eq!(repo.qual.as_deref(), Some("Billing"));
    let find = got(&pf, "Find");
    assert_eq!(find.kind, DefKind::Method);
    assert_eq!(find.qual.as_deref(), Some("Repo"));
    assert_eq!((find.start_line, find.end_line), (7, 10), "{}", describe(&pf));
    let same = got(&pf, "SameLineAsync");
    assert!(same.is_test, "{}", describe(&pf));
    assert_eq!(same.qual.as_deref(), Some("Repo"));
    assert_eq!((same.start_line, same.end_line), (11, 11), "{}", describe(&pf));
    assert!(has_call(&pf, "LoadAsync", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "LoadAsync", None), Some("SameLineAsync".into()));
    assert!(!has_call(&pf, "default", None));
    assert!(!has_call(&pf, "Trait", None));
    assert!(!got(&pf, "NotTest").is_test);
    let name = got(&pf, "Name");
    assert_eq!(name.kind, DefKind::Variable);
    assert_eq!(name.qual.as_deref(), Some("Repo"));
    let count = got(&pf, "Count");
    assert_eq!(count.kind, DefKind::Method);
    assert_eq!(count.qual.as_deref(), Some("Repo"));
    assert_eq!((count.start_line, count.end_line), (15, 15), "{}", describe(&pf));
    let ctor = pf.defs.iter().find(|d| d.name == "Repo" && d.kind == DefKind::Method);
    assert!(ctor.is_some(), "missing ctor\n{}", describe(&pf));
    assert_eq!(ctor.unwrap().start_line, 6);
    // Qualified type hints also keep a simple-name fallback.
    let src2 = "class C { void M() { var helper = new Billing.Helper(); } }\n";
    let pf2 = parse_file("src/C.cs", src2);
    assert!(has_typed(&pf2, "helper", "Billing.Helper"), "{}", describe(&pf2));
    assert!(has_typed(&pf2, "helper", "Helper"), "{}", describe(&pf2));
    // `global using` is recognized as an import.
    let pf3 = parse_file("src/U.cs", "global using System.Text;\nusing Dict = System.Collections.Generic.Dictionary;\n");
    let mods: Vec<&str> = pf3.imports.iter().map(|i| i.module.as_str()).collect();
    assert_eq!(mods, vec!["System.Text", "System.Collections.Generic.Dictionary"], "{}", describe(&pf3));
    assert_eq!(pf3.imports[0].bindings[0].kind, ImportKind::Glob);
    assert_eq!(pf3.imports[1].bindings[0].local, "Dict");
    assert_eq!(pf3.imports[1].bindings[0].original, "Dictionary");
}

#[test]
fn java_generic_constructor_nested_box_and_static_constants() {
    let src = r#"package com.acme;
public class Box<T> {
    public static final int LIMIT = 10;
    public <U> Box(U seed) { }
    @Test
    public <R> R map(java.util.function.Function<T, R> fn) throws Exception {
        Box<String> b = new Box<String>("x");
        b.get();
        return fn.apply(null);
    }
    public T get() { return null; }
}
"#;
    let pf = parse_file("src/main/java/com/acme/Box.java", src);
    let bx = got(&pf, "Box");
    assert_eq!(bx.kind, DefKind::Class);
    assert_eq!(bx.qual, None);
    let ctor = pf
        .defs
        .iter()
        .find(|d| d.name == "Box" && d.kind == DefKind::Method)
        .unwrap_or_else(|| panic!("missing generic ctor\n{}", describe(&pf)));
    assert_eq!(ctor.qual.as_deref(), Some("Box"));
    assert_eq!(ctor.start_line, 4, "{}", describe(&pf));
    let map = got(&pf, "map");
    assert!(map.is_test, "{}", describe(&pf));
    assert_eq!(map.qual.as_deref(), Some("Box"));
    assert_eq!((map.start_line, map.end_line), (6, 10), "{}", describe(&pf));
    assert_eq!(got(&pf, "LIMIT").kind, DefKind::Constant);
    let get = got(&pf, "get");
    assert_eq!(get.qual.as_deref(), Some("Box"));
    assert!(!get.is_test, "{}", describe(&pf));
    assert!(has_typed(&pf, "b", "Box"), "{}", describe(&pf));
    assert!(has_typed(&pf, "fn", "java.util.function.Function"), "{}", describe(&pf));
    assert!(has_typed(&pf, "fn", "Function"), "{}", describe(&pf));
    assert!(has_call(&pf, "get", Some("b")), "{}", describe(&pf));
    assert!(has_call(&pf, "apply", Some("fn")), "{}", describe(&pf));
    assert!(has_call(&pf, "Box", None), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "get", Some("b")), Some("map".into()));
    assert_eq!(caller_name(&pf, "apply", Some("fn")), Some("map".into()));
    let derived = "class Derived extends Base implements Runnable\n{\n    void run() { }\n}\n";
    let pf2 = parse_file("src/Derived.java", derived);
    assert_eq!(pf2.bases, vec!["Base".to_string()], "{}", describe(&pf2));
    assert_eq!(got(&pf2, "run").qual.as_deref(), Some("Derived"));
}

#[test]
fn cpp_nested_namespaces_classes_using_declarations_and_typed_fallbacks() {
    let src = r#"namespace outer::inner {
class Outer {
public:
    class Inner {
    public:
        int value() const { return 1; }
    };
    int run() { Inner i; i.value(); return 0; }
};
}
using outer::inner::Outer;
int use() { Outer o; o.run(); return 0; }

void extra(app::Order* order) {
    auto copy = app::Order();
    copy.validate();
}
"#;
    let pf = parse_file("src/outer.cpp", src);
    let ns = got(&pf, "outer::inner");
    assert_eq!(ns.kind, DefKind::Module);
    let outer = got(&pf, "Outer");
    assert_eq!(outer.kind, DefKind::Class);
    assert_eq!(outer.qual.as_deref(), Some("outer::inner"));
    let inner = got(&pf, "Inner");
    assert_eq!(inner.kind, DefKind::Class);
    assert_eq!(inner.qual.as_deref(), Some("outer::inner::Outer"));
    let value = got(&pf, "value");
    assert_eq!(value.kind, DefKind::Method);
    assert_eq!(value.qual.as_deref(), Some("Inner"));
    assert_eq!((value.start_line, value.end_line), (6, 6), "{}", describe(&pf));
    let run = got(&pf, "run");
    assert_eq!(run.kind, DefKind::Method);
    assert_eq!(run.qual.as_deref(), Some("Outer"));
    let imp = &pf.imports[0];
    assert_eq!(imp.module, "outer::inner::Outer");
    assert_eq!(imp.bindings[0].kind, ImportKind::Named);
    assert_eq!(imp.bindings[0].local, "Outer");
    assert_eq!(imp.bindings[0].original, "Outer");
    // i: Inner; o: Outer; order/copy from qualified app::Order (+ simple fallback Order).
    assert!(has_typed(&pf, "i", "Inner"), "{}", describe(&pf));
    assert!(has_typed(&pf, "o", "Outer"), "{}", describe(&pf));
    assert!(has_typed(&pf, "order", "app::Order"), "{}", describe(&pf));
    assert!(has_typed(&pf, "order", "Order"), "{}", describe(&pf));
    assert!(has_typed(&pf, "copy", "app::Order"), "{}", describe(&pf));
    assert!(has_typed(&pf, "copy", "Order"), "{}", describe(&pf));
    assert!(has_call(&pf, "value", Some("i")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "value", Some("i")), Some("run".into()));
    assert!(has_call(&pf, "run", Some("o")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "run", Some("o")), Some("use".into()));
    assert!(has_call(&pf, "validate", Some("copy")), "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "validate", Some("copy")), Some("extra".into()));
    // Out-of-line free function stays qual=None.
    assert_eq!(got(&pf, "extra").qual, None);
    let derived = "class Derived : public Base, private Mixin\n{\npublic:\n    void f();\n};\n";
    let pf2 = parse_file("src/derived.hpp", derived);
    assert_eq!(pf2.bases, vec!["Base".to_string(), "Mixin".to_string()], "{}", describe(&pf2));
}

#[test]
fn cpp_multiline_macros_are_not_call_sites_and_field_lists_take_first_name() {
    let src = r#"#define CHECK(x) \
    do { verify_macro(x); } while (0)
struct Point
{
    int x, y;
    double scale = 1.0;
};
int caller()
{
    verify_macro(1);
    return 0;
}
"#;
    let pf = parse_file("src/macro.cpp", src);
    // No call attributed to the macro continuation line: only the real call in caller().
    let verify_calls: Vec<&CallSite> = pf.calls.iter().filter(|c| c.callee == "verify_macro").collect();
    assert_eq!(verify_calls.len(), 1, "{}", describe(&pf));
    assert_eq!(caller_name(&pf, "verify_macro", None), Some("caller".into()));
    // First declarator name of `int x, y;` is x (not y).
    let names = def_names(&pf);
    assert!(names.contains(&"x"), "{}", describe(&pf));
    assert!(!names.contains(&"y"), "{}", describe(&pf));
    assert!(names.contains(&"scale"), "{}", describe(&pf));
}

#[test]
fn malformed_inputs_never_panic_and_spans_stay_in_bounds() {
    let snippets = [
        "",
        "{{{{",
        "}}}}",
        "\"unterminated",
        "/*",
        "R\"(",
        "R\"tag(x",
        "namespace",
        "class",
        "using",
        "@",
        "public class X { void M(",
        "namespace a { class B { void f() { g(); }",
        "package ; import ;",
        "public <T extends> List< filter(",
        "template <",
        "template <typename T>",
        "enum { A, B };",
        "operator",
        "~",
        "::",
        "class A : public B {",
        "??? (((",
        "'''",
        "\"\"\"",
        "$@\"",
        "@$\"",
        "\u{FEFF}class A { void f() {} }",
        "int f() { return /* open",
        "int f() { return \"open",
    ];
    for (path, _) in [
        ("src/x.cs", Lang::CSharp),
        ("src/X.java", Lang::Java),
        ("src/x.cpp", Lang::Cpp),
    ] {
        for snip in snippets {
            let pf = parse_file(path, snip);
            let line_count = if snip.is_empty() { 0 } else { snip.lines().count().max(1) as u32 };
            for d in &pf.defs {
                assert!(d.start_line >= 1 && d.end_line >= d.start_line, "bad span for {path} {snip:?}: {d:?}");
                assert!(d.end_line <= line_count, "span past EOF for {path} {snip:?}: {d:?} lines={line_count}");
                assert!(d.header_line >= d.start_line && d.header_line <= d.end_line, "bad header for {path} {snip:?}: {d:?}");
            }
            for c in &pf.calls {
                assert!(c.line >= 1 && c.line <= line_count.max(1), "bad call line for {path} {snip:?}: {c:?}");
            }
        }
    }
}