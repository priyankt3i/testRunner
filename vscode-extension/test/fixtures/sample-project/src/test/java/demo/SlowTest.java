package demo; import org.testng.annotations.Test;
public class SlowTest { @Test public void slow() throws Exception { Thread.sleep(60000); } }
