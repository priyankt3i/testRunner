package demo; import org.testng.annotations.Test;
public class FailTest { @Test public void bad() { throw new AssertionError("boom"); } }
